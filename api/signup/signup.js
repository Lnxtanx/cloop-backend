const express = require('express')
const jwt = require('jsonwebtoken')
const CurriculumAutoTrigger = require('../../services/curriculum-auto-trigger')
const { authenticateToken } = require('../../middleware/auth')
const {
	stripHiddenChars,
	normalizeEmail,
	isValidEmail,
	isSyntheticGuestEmail,
	parsePhoneInput,
} = require('../../lib/contact-utils')
const { sendGuestIdEmail } = require('../../services/email/resend-service')

const router = express.Router()

const prisma = require('../../lib/prisma')
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key'
const RESEND_COOLDOWN_MS = 30 * 1000
const resendCooldowns = new Map()

async function generateUniqueGuestId(requestedGuestId) {
	if (requestedGuestId) {
		const trimmed = stripHiddenChars(requestedGuestId).toUpperCase()
		if (typeof prisma.users.findFirst === 'function') {
			const existing = await prisma.users.findFirst({
				where: {
					OR: [
						{ guest_id: { equals: trimmed, mode: 'insensitive' } },
						{ email: { equals: trimmed, mode: 'insensitive' } },
					],
				},
				select: { user_id: true },
			})
			if (existing) {
				const err = new Error('Guest ID is already in use')
				err.statusCode = 409
				err.field = 'guestId'
				throw err
			}
		}
		return trimmed
	}

	for (let attempt = 0; attempt < 6; attempt++) {
		const candidate = `GUEST-${Math.floor(10000 + Math.random() * 90000)}`
		if (typeof prisma.users.findFirst !== 'function') {
			return candidate
		}
		const existing = await prisma.users.findFirst({
			where: {
				OR: [
					{ guest_id: { equals: candidate, mode: 'insensitive' } },
					{ email: { equals: candidate, mode: 'insensitive' } },
				],
			},
			select: { user_id: true },
		})
		if (!existing) {
			return candidate
		}
	}

	return `GUEST-${Math.floor(100000 + Math.random() * 900000)}`
}

// POST /api/signup/
// body: { name, email, phone, guestId?, grade_level?, board?, subjects?, preferred_language?, second_language?, study_goal?, fluencyLevel?, isEnglishApp? }
router.post('/', async (req, res) => {
	const {
		name,
		email,
		phone,
		guestId,
		grade_level,
		board,
		subjects,
		preferred_language,
		second_language,
		study_goal,
		fluencyLevel,
		course_track,
		gig_role,
		speech_speed,
		isEnglishApp,
	} = req.body || {}

	const cleanName = stripHiddenChars(name)
	if (!cleanName) {
		return res.status(400).json({ error: 'Name is required', field: 'name' })
	}

	const isEnglishQuickSignup = Boolean(isEnglishApp) && !email && !phone
	let normalizedEmail = ''
	let phoneInfo = { valid: false, normalized: null, candidates: [] }

	if (!isEnglishQuickSignup) {
		normalizedEmail = normalizeEmail(email)
		if (!isValidEmail(normalizedEmail) || isSyntheticGuestEmail(normalizedEmail)) {
			return res.status(400).json({ error: 'Please enter a valid email address', field: 'email' })
		}

		phoneInfo = parsePhoneInput(phone)
		if (!phoneInfo.valid) {
			return res.status(400).json({ error: 'Please enter a valid phone number (10 to 15 digits)', field: 'phone' })
		}
	} else {
		if (email) normalizedEmail = normalizeEmail(email)
		if (phone) phoneInfo = parsePhoneInput(phone)
	}

	try {
		if (!isEnglishQuickSignup && typeof prisma.users.findFirst === 'function') {
			const existingEmail = await prisma.users.findFirst({
				where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
				select: { user_id: true },
			})
			if (existingEmail) {
				return res.status(409).json({
					error: 'An account with this email already exists. Please sign in instead.',
					field: 'email',
				})
			}

			const existingPhone = await prisma.users.findFirst({
				where: { phone: { in: phoneInfo.candidates } },
				select: { user_id: true },
			})
			if (existingPhone) {
				return res.status(409).json({
					error: 'An account with this phone number already exists. Please sign in instead.',
					field: 'phone',
				})
			}
		}

		const finalGuestId = await generateUniqueGuestId(guestId)
		const storedEmail = normalizedEmail || finalGuestId
		const storedPhone = phoneInfo.valid ? phoneInfo.normalized : null
		const hasRealEmail = Boolean(normalizedEmail && isValidEmail(normalizedEmail) && !isSyntheticGuestEmail(normalizedEmail))
		const cleanSecondLanguage = stripHiddenChars(second_language) || null
		// Look up the actual database records to get their names/codes
		let boardName = null
		let languageName = null
		// Validate grade level exists before creating user
		let gradeRecord = null;
		if (grade_level) {
			// grade_level is expected to be the grade name now (e.g., "Grade 6")
			// Use findFirst because `name` is not necessarily a unique field in the schema.
			gradeRecord = await prisma.grade_levels.findFirst({ 
				where: { name: grade_level }
			});
			if (!gradeRecord) {
				return res.status(400).json({ error: 'Invalid grade level' });
			}
		}
		
		if (board) {
			const parsedBoardId = parseInt(board);
			if (!isNaN(parsedBoardId)) {
				const boardRecord = await prisma.boards.findUnique({ 
					where: { id: parsedBoardId }
				});
				if (boardRecord) {
					boardName = boardRecord.name;
				}
			} else {
				boardName = board;
			}
		}
		
		if (preferred_language) {
			const parsedLangId = parseInt(preferred_language);
			if (!isNaN(parsedLangId)) {
				// Numeric ID — look up by id
				const languageRecord = await prisma.languages.findUnique({ 
					where: { id: parsedLangId }
				});
				if (languageRecord) {
					languageName = languageRecord.name;
				}
			} else {
				// String name (e.g. "English") — use directly
				languageName = preferred_language;
			}
		}

		// Create the user with real email/phone + dedicated Guest ID
		const user = await prisma.users.create({
			data: {
				name: cleanName,
				email: storedEmail,
				phone: storedPhone,
				guest_id: finalGuestId,
				// Store the grade name as the user's grade_level (per frontend change)
				grade_level: gradeRecord ? gradeRecord.name : null,
				board: boardName,
				subjects: [], // Keep empty array since we'll use user_subjects table
				preferred_language: languageName,
				second_language: cleanSecondLanguage,
				study_goal,
			},
			select: {
				user_id: true,
				name: true,
				email: true,
				phone: true,
				guest_id: true,
				preferred_language: true,
				second_language: true,
				created_at: true,
				num_chats: true,
				num_lessons: true,
			}
		})

		// Initialize learner_profiles with course selection, second_language & english_level when available (e.g. Cloop English signup)
		if (
			(Boolean(isEnglishApp) || cleanSecondLanguage || fluencyLevel || course_track) &&
			prisma.learner_profiles &&
			typeof prisma.learner_profiles.upsert === 'function'
		) {
			try {
				const rawCourse = String(course_track || study_goal || '').toLowerCase()
				const resolvedCourse = /gig|worker|job\s*english/i.test(rawCourse)
					? 'gig'
					: /grad|interview|career|workplace/i.test(rawCourse)
						? 'graduate'
						: null
				const rawLevel = String(speech_speed || fluencyLevel || '').toLowerCase()
				const normSpeed = /adv|fluent|c1|c2/.test(rawLevel)
					? 'advanced'
					: /inter|b1|b2/.test(rawLevel)
						? 'intermediate'
						: 'basic'
				const initialPrefs = {}
				if (resolvedCourse) initialPrefs.active_course = resolvedCourse
				if (fluencyLevel || speech_speed) initialPrefs.speech_speed = normSpeed
				if (gig_role) {
					initialPrefs.gig = { role: String(gig_role).trim().toLowerCase(), lessonsDone: 0, mastered: [], toReview: [], soundsToPractise: [] }
				}
				if (resolvedCourse === 'graduate') {
					initialPrefs.graduate = { level: normSpeed, lessonsDone: 0, mastered: [], attempts: {}, toReview: [], history: [] }
				}

				await prisma.learner_profiles.upsert({
					where: { user_id: user.user_id },
					update: {
						second_language: cleanSecondLanguage || undefined,
						native_language: cleanSecondLanguage || languageName || undefined,
						english_level: fluencyLevel || undefined,
						...(Object.keys(initialPrefs).length > 0 ? { track_preferences: initialPrefs } : {}),
						updated_at: new Date(),
					},
					create: {
						user_id: user.user_id,
						native_language: cleanSecondLanguage || languageName || 'Hindi',
						second_language: cleanSecondLanguage,
						english_level: fluencyLevel || 'Beginner',
						...(Object.keys(initialPrefs).length > 0 ? { track_preferences: initialPrefs } : {}),
					},
				})
			} catch (lpErr) {
				console.warn('[Signup] Non-fatal learner_profiles init warning:', lpErr.message)
			}
		}

		// Create user_subjects entries if subjects were selected
		let subjectCodes = [];
		if (subjects && Array.isArray(subjects) && subjects.length > 0) {
			const validNumericSubjectIds = subjects
				.map(id => parseInt(id))
				.filter(id => !isNaN(id));

			if (validNumericSubjectIds.length > 0) {
				const userSubjectsData = validNumericSubjectIds.map(subjectId => ({
					user_id: user.user_id,
					subject_id: subjectId
				}));
				
				await prisma.user_subjects.createMany({
					data: userSubjectsData,
					skipDuplicates: true
				});

				// Get subject codes for the users.subjects array
				const subjectRecords = await prisma.subjects.findMany({
					where: {
						id: { in: validNumericSubjectIds }
					},
					select: { code: true }
				});
				subjectCodes = subjectRecords.map(s => s.code).filter(Boolean);
			} else {
				// Non-numeric subject names passed directly, e.g. ["English"]
				subjectCodes = subjects.filter(s => typeof s === 'string' && isNaN(parseInt(s)));
			}

			// Update user with subject codes
			if (subjectCodes.length > 0) {
				await prisma.users.update({
					where: { user_id: user.user_id },
					data: { subjects: subjectCodes }
				});
			}
		}

		// End subjects block

		// Auto-trigger curriculum generation setup for new user unless skipped (e.g. for English app)
		if (!req.body.skipCurriculumGeneration && !req.body.isEnglishApp) {
			try {
				await CurriculumAutoTrigger.handleUserSignup(user.user_id);
				console.log(`✓ Content generation setup completed for user ${user.user_id}`);
			} catch (error) {
				console.error('Auto-trigger curriculum generation setup after signup failed:', error);
				// Don't fail signup if content generation setup fails
			}
		} else {
			console.log(`ℹ Curriculum generation skipped for user ${user.user_id} (English App/Custom focus)`);
		}

		const resolvedGuestId = user.guest_id || finalGuestId
		const tokenPayload = {
			user_id: user.user_id,
			email: user.email,
			guest_id: resolvedGuestId,
			name: user.name,
		}
		const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '7d' })

		// Best-effort email delivery of Guest ID via Resend; never fails account creation
		let emailResult = { sent: false, error: null }
		if (hasRealEmail) {
			emailResult = await sendGuestIdEmail({
				to: user.email,
				name: user.name,
				guestId: resolvedGuestId,
				isEnglishApp: Boolean(isEnglishApp),
			})
		}

		return res.status(201).json({
			token,
			user: {
				id: String(user.user_id),
				user_id: user.user_id,
				name: user.name,
				email: user.email,
				phone: user.phone || null,
				guest_id: resolvedGuestId,
				preferred_language: user.preferred_language || null,
				second_language: user.second_language || null,
			},
			guestId: resolvedGuestId,
			emailSent: Boolean(emailResult.sent),
			emailError: emailResult.sent ? null : (emailResult.error || null),
		})

	} catch (err) {
		if (err && err.statusCode) {
			return res.status(err.statusCode).json({ error: err.message, field: err.field })
		}
		// Handle unique constraint errors from Prisma cleanly
		if (err && err.code === 'P2002') {
			const targets = Array.isArray(err.meta?.target)
				? err.meta.target.join(',').toLowerCase()
				: String(err.meta?.target || '').toLowerCase()
			if (targets.includes('phone')) {
				return res.status(409).json({
					error: 'An account with this phone number already exists. Please sign in instead.',
					field: 'phone',
				})
			}
			if (targets.includes('guest_id')) {
				return res.status(409).json({
					error: 'Guest ID already in use. Please try again.',
					field: 'guestId',
				})
			}
			return res.status(409).json({
				error: 'An account with this email already exists. Please sign in instead.',
				field: 'email',
			})
		}
		console.error(err)
		return res.status(500).json({ error: 'Server error' })
	}
})

// POST /api/signup/resend-code
// Re-sends the authenticated user's Guest ID code to their registered email via Resend
router.post('/resend-code', authenticateToken, async (req, res) => {
	const userId = req.user?.user_id
	if (!userId) {
		return res.status(401).json({ error: 'Authentication required' })
	}

	const now = Date.now()
	const lastSentAt = resendCooldowns.get(userId) || 0
	if (now - lastSentAt < RESEND_COOLDOWN_MS) {
		const retryAfterSeconds = Math.ceil((RESEND_COOLDOWN_MS - (now - lastSentAt)) / 1000)
		return res.status(429).json({
			error: `Please wait ${retryAfterSeconds}s before requesting another email.`,
			retryAfterSeconds,
		})
	}

	try {
		const user = await prisma.users.findUnique({
			where: { user_id: userId },
			select: {
				user_id: true,
				name: true,
				email: true,
				guest_id: true,
			},
		})

		if (!user) {
			return res.status(404).json({ error: 'User not found' })
		}

		if (!isValidEmail(user.email) || isSyntheticGuestEmail(user.email)) {
			return res.status(400).json({ error: 'No valid email address is registered for this account.' })
		}

		const guestId = user.guest_id || user.email
		const emailResult = await sendGuestIdEmail({
			to: user.email,
			name: user.name,
			guestId,
			isEnglishApp: Boolean(req.body && req.body.isEnglishApp),
		})

		if (!emailResult.sent) {
			return res.status(502).json({
				error: emailResult.error || 'Could not send email right now. Please try again later.',
				emailSent: false,
			})
		}

		resendCooldowns.set(userId, now)
		if (resendCooldowns.size > 1000) {
			for (const [k, ts] of resendCooldowns.entries()) {
				if (now - ts > RESEND_COOLDOWN_MS) resendCooldowns.delete(k)
			}
		}

		return res.json({
			success: true,
			emailSent: true,
			email: user.email,
		})
	} catch (err) {
		console.error('[Signup] Resend code failed:', err)
		return res.status(500).json({ error: 'Server error' })
	}
})

module.exports = router

