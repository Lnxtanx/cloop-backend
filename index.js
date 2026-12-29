const express = require('express')
const cors = require('cors')
const dotenv = require('dotenv')
const path = require('path')
const http = require('http')
const WebSocket = require('ws')
const url = require('url')
const jwt = require('jsonwebtoken')
const { startContinuousProcessing } = require('./services/background-processor')

dotenv.config({ path: path.join(__dirname, '.env') })

const app = express()

// Configure CORS for development and production
const corsOptions = {
	origin: function (origin, callback) {
		// Allow requests with no origin (mobile apps, curl, server-to-server) or local file:// ("null")
		if (!origin || origin === 'null') return callback(null, true);

		// Allow any localhost or 127.0.0.1 port (Vite on 5173, Next on 3000, React, Expo, etc.)
		if (/^https?:\/\/localhost(:\d+)?$/.test(origin) || /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) {
			return callback(null, true);
		}

		// Allow all local network IPs for development
		if (/^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2[0-9]|3[01])\.\d+\.\d+)(:\d+)?$/.test(origin)) {
			return callback(null, true);
		}

		// Allow all cloopapp.com domains and subdomains
		try {
			const hostname = new URL(origin).hostname;
			if (hostname === 'cloopapp.com' || hostname.endsWith('.cloopapp.com')) {
				return callback(null, true);
			}
		} catch (_) {}

		const allowedOrigins = [
			process.env.FRONTEND_URL,
			'https://learn.cloopapp.com',
			'https://english.cloopapp.com',
			'https://cloopapp.com',
			'https://api.cloopapp.com',
		].filter(Boolean);

		if (allowedOrigins.indexOf(origin) !== -1 || process.env.NODE_ENV === 'development') {
			return callback(null, true);
		}

		// Return false cleanly rather than throwing an uncaught error
		return callback(null, false);
	},
	credentials: true,
	methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
	allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Billing-Admin-Key'],
}

app.use(cors(corsOptions))
app.use(express.json({
	verify: (req, _res, buf) => {
		req.rawBody = buf
	},
}))

// Serve Turn Inspector & Context Observatory Dashboard
app.use('/inspector', express.static(path.join(__dirname, 'public/inspector')))

// Mount API routes
app.use('/api/signup', require('./api/signup/signup'))
app.use('/api/signup/options', require('./api/signup/options'))
app.use('/api/login', require('./api/login/login'))
app.use('/api/demo', require('./api/demo/demo'))

// Feedback routes
app.use('/api/feedback', require('./api/feedback/feedback'))

// Profile routes
app.use('/api/profile', require('./api/profile/get-profile'))
app.use('/api/profile', require('./api/profile/update'))
app.use('/api/profile', require('./api/profile/push-token'))
app.use('/api/profile', require('./api/profile/manage-subjects'))
app.use('/api/profile/chat-history', require('./api/profile/chat-history'))
app.use('/api/profile/metrics', require('./api/profile/metrics'))
app.use('/api/profile/learning-analytics', require('./api/profile/learning-analytics'))
app.use('/api/profile/teacher-analytics', require('./api/profile/teacher-analytics'))
// Chapters and Topics routes
app.use('/api/chapters', require('./api/chapters/chapters'))
app.use('/api/topics', require('./api/topics/topics'))
// Topic Chat routes
app.use('/api/topic-chats', require('./api/topic-chats/topic-chats'))
// Normal Chat routes
app.use('/api/normal-chat', require('./api/normal-chat/normal-chat'))
// Media Search routes (YouTube, Images)
app.use('/api/media', require('./api/media/media'))
// Content Generation (AI Pipeline) routes
app.use('/api/content-generation', require('./api/content-generation/content-generation'))
app.use('/api/saved-topics', require('./api/saved-topics/saved-topics'))
app.use('/api/notifications', require('./api/notifications/notifications'))
// Practice Tests routes
app.use('/api/practice-tests', require('./api/practice-tests/practice-tests'))
app.use('/api/practice-analytics', require('./api/practice-tests/analytics'))
app.use('/api/standard-exams', require('./api/practice-tests/standard-exams'))
app.use('/api/internal/tools', require('./api/internal/tools'))
// AI Token Analytics routes
app.use('/api/analytics/tokens', require('./api/analytics/tokens'))
// User Analytics routes (presence, heartbeat, streaks, completion)
app.use('/api/analytics', require('./api/analytics/user-analytics'))

// AI Avatar routes (live Tavus PAL, voice only)
app.use('/api/avatar', require('./api/avatar/avatar'))

// Global English Learning routes
app.use('/api/english', require('./api/english/english-routes'))
app.use('/api/english/chat', require('./api/english/english-chat-routes'))
app.use('/api/english/analytics', require('./api/english/english-analytics-routes'))
app.use('/api/english/vocabulary', require('./api/english/english-vocabulary-routes'))

// English Speaking Assessment routes
app.use('/api/assessment', require('./api/assessment/assessment-routes'))

// Voice Practice Sessions & Learner Profile (v2 Architecture)
app.use('/api/voice-sessions', require('./api/voice-sessions/voice-session-routes'))
app.use('/api/learner-profile', require('./api/voice-sessions/learner-profile-routes'))

// Pay-As-You-Go Billing, DB Pricing Config, Wallet & Razorpay Checkout
const billingRouter = require('./api/billing/billing')
app.use('/api/billing', billingRouter)
app.use('/api', billingRouter.createOrderAliasRouter())

// Public read-only curriculum catalog & sitemap routes for SEO
app.use('/api/public/curriculum', require('./api/curriculum/public-curriculum'))

const PORT = process.env.PORT || 4000
const HOST = process.env.HOST || '0.0.0.0' // Listen on all network interfaces

// Create HTTP server for both Express and WebSocket
const server = http.createServer(app)

// Voice WebSocket upgrade (voice practice + speaking assessment)
// Gemini Live duplex session is owned by ai/agents/english-voice; this adapter
// only handles auth, session verification and client wiring.
const { handleAssessmentWsUpgrade } = require('./services/english-voice/live-proxy')
handleAssessmentWsUpgrade(server)

server.listen(PORT, HOST, async () => {
	console.log(`\n🚀 Backend server listening on ${HOST}:${PORT}`)
	console.log(`Environment: ${process.env.NODE_ENV || 'development'}`)
	console.log('='.repeat(60))

	// Start continuous background processor
	console.log('\n🔄 Initializing Content Generation Background Processor...')
	try {
		// Wait 3 seconds after server starts, then start continuous processing
		setTimeout(async () => {
			try {
				await startContinuousProcessing()
			} catch (error) {
				console.error('❌ Error starting background processor:', error)
			}
		}, 3000)
	} catch (error) {
		console.error('❌ Failed to initialize background processor:', error)
	}
})

// Graceful shutdown
process.on('SIGINT', async () => {
	console.log('\n\n🛑 Shutting down server...')
	const { stopContinuousProcessing } = require('./services/background-processor')
	await stopContinuousProcessing()

	// Close HTTP server
	server.close()

	process.exit(0)
})

process.on('SIGTERM', async () => {
	console.log('\n\n🛑 Shutting down server...')
	const { stopContinuousProcessing } = require('./services/background-processor')
	await stopContinuousProcessing()

	// Close HTTP server
	server.close()

	process.exit(0)
})

module.exports = app
