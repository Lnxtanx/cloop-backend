const express = require('express')
const jwt = require('jsonwebtoken')

const router = express.Router()

const prisma = require('../../lib/prisma')
const { authenticateToken } = require('../../middleware/auth')
const { stripHiddenChars, parsePhoneInput } = require('../../lib/contact-utils')

const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key'

function authorizeUserOwner(req, res, next) {
	const id = Number(req.params.id)
	if (!id) return res.status(400).json({ error: 'invalid id' })
	if (!req.user || req.user.user_id !== id) {
		return res.status(403).json({ error: 'Forbidden: Access denied to user account' })
	}
	next()
}

// POST /api/login/  { emailOrPhone }
// New behavior: accept an email or phone and return the user if found (no password required)
router.post('/', async (req, res) => {
	console.log('Login request received:', req.body);

	const { emailOrPhone } = req.body || {};
	const cleanInput = stripHiddenChars(emailOrPhone);

	if (!cleanInput) {
		console.log('Login error: emailOrPhone required');
		return res.status(400).json({ error: 'Please enter your Guest ID, email, or phone number' });
	}

	try {
		console.log(`Searching for user with cleanInput="${cleanInput}"`);

		const phoneInfo = parsePhoneInput(cleanInput);
		let parsedUserId = null;
		// Only parse pure numeric user IDs (< 8 digits) — never parse random GUEST-xxxxx numbers as user_id
		if (/^\d{1,7}$/.test(cleanInput)) {
			const id = parseInt(cleanInput, 10);
			if (!isNaN(id) && id > 0 && id <= 2147483647) {
				parsedUserId = id;
			}
		}

		// Exact lookup across Guest ID, registered email, and normalized phone variants
		const orConditions = [
			{ guest_id: { equals: cleanInput, mode: 'insensitive' } },
			{ email: { equals: cleanInput, mode: 'insensitive' } },
			{ phone: { equals: cleanInput, mode: 'insensitive' } },
		];

		if (phoneInfo.valid && phoneInfo.candidates.length > 0) {
			orConditions.push({ phone: { in: phoneInfo.candidates } });
		}
		if (parsedUserId !== null) {
			orConditions.push({ user_id: parsedUserId });
		}

		const user = await prisma.users.findFirst({
			where: { OR: orConditions },
		});

		if (!user) {
			console.log('User not found for:', cleanInput);
			return res.status(401).json({ error: 'User not found. Please check your Guest ID, email, or phone number, or click Sign Up.' });
		}

		console.log('User found:', { user_id: user.user_id, email: user.email, guest_id: user.guest_id, name: user.name });

		const payload = {
			user_id: user.user_id,
			email: user.email,
			guest_id: user.guest_id || null,
			phone: user.phone || null,
			name: user.name,
			preferred_language: user.preferred_language || null,
			second_language: user.second_language || null,
		}

		// Always generate a token since JWT_SECRET is required
		const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' })
		console.log('Login successful, token generated');

		// Create Welcome Notification
		const notificationService = require('../../services/notifications');
		try {
			// Check if we already have a recent welcome notification to avoid spamming on re-logins
			// For this request, we'll just create it as requested "when user loged"
			await notificationService.createNotification(
				user.user_id,
				'Welcome back!',
				`Hello ${user.name}, welcome back to Cloop!`,
				'welcome'
			);

			// Create User Info Notification with delay
			setTimeout(async () => {
				const subjectText = user.subjects && user.subjects.length > 0
					? `Your selected subjects: ${user.subjects.join(', ')}`
					: 'You have not selected any subjects yet.';

				try {
					await notificationService.createNotification(
						user.user_id,
						'Your Profile',
						`Name: ${user.name}\n${subjectText}\nGrade: ${user.grade_level || 'Not set'}`,
						'info'
					);
				} catch (err) {
					console.error('Error creating delayed notification:', err);
				}
			}, 2000); // 2 second delay
		} catch (notifError) {
			console.error('Error creating login notifications:', notifError);
			// Don't block login if notification fails
		}

		return res.json({ token, user: payload })
	} catch (err) {
		console.error('Login server error:', err)
		return res.status(500).json({ error: 'Server error' })
	}
})

// --- Simple user CRUD for account management -

// GET /api/login/users/:id
router.get('/users/:id', authenticateToken, authorizeUserOwner, async (req, res) => {
	const id = Number(req.params.id)
	if (!id) return res.status(400).json({ error: 'invalid id' })

	try {
		const user = await prisma.users.findUnique({
			where: { user_id: id },
			select: {
				user_id: true,
				name: true,
				email: true,
				phone: true,
				guest_id: true,
				second_language: true,
				created_at: true,
				num_chats: true,
				num_lessons: true,
				grade_level: {
					select: {
						id: true,
						code: true,
						name: true
					}
				},
				board: {
					select: {
						id: true,
						code: true,
						name: true,
						country: true
					}
				},
				preferred_language: {
					select: {
						id: true,
						code: true,
						name: true,
						native_name: true
					}
				}
			}
		})

		if (!user) return res.status(404).json({ error: 'User not found' })
		return res.json({ user })
	} catch (err) {
		console.error(err)
		return res.status(500).json({ error: 'Server error' })
	}
})

// PUT /api/login/users/:id  body: fields to update (name, grade_level, board, subjects, preferred_language, study_goal)
router.put('/users/:id', authenticateToken, authorizeUserOwner, async (req, res) => {
	const id = Number(req.params.id)
	if (!id) return res.status(400).json({ error: 'invalid id' })

	const { name, grade_level_id, board_id, subjects, language_id, study_goal, phone, second_language } = req.body

	try {
		const data = {}
		if (name) data.name = name
		if (grade_level_id !== undefined) data.grade_level_id = grade_level_id
		if (board_id !== undefined) data.board_id = board_id
		if (subjects !== undefined) data.subjects = subjects
		if (language_id !== undefined) data.language_id = language_id
		if (study_goal !== undefined) data.study_goal = study_goal
		if (second_language !== undefined) data.second_language = stripHiddenChars(second_language) || null
		if (phone !== undefined) {
			const parsedPhone = parsePhoneInput(phone)
			data.phone = parsedPhone.valid ? parsedPhone.normalized : (stripHiddenChars(phone) || null)
		}

		const updated = await prisma.users.update({
			where: { user_id: id },
			data,
			select: {
				user_id: true,
				name: true,
				email: true,
				phone: true,
				guest_id: true,
				grade_level: true,
				board: true,
				subjects: true,
				preferred_language: true,
				second_language: true,
				study_goal: true,
				created_at: true,
				num_chats: true,
				num_lessons: true,
			}
		})

		return res.json({ user: updated })
	} catch (err) {
		console.error(err)
		return res.status(500).json({ error: 'Server error' })
	}
})

// DELETE /api/login/users/:id
router.delete('/users/:id', authenticateToken, authorizeUserOwner, async (req, res) => {
	const id = Number(req.params.id)
	if (!id) return res.status(400).json({ error: 'invalid id' })

	try {
		await prisma.users.delete({ where: { user_id: id } })
		return res.json({ ok: true })
	} catch (err) {
		console.error(err)
		return res.status(500).json({ error: 'Server error' })
	}
})

module.exports = router

