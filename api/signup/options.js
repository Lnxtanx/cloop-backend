const express = require('express');
const router = express.Router();

const prisma = require('../../lib/prisma');
const {
	getBoardAliases,
	isIcseBoard,
	getGradeAliases,
	compareGradeNames,
} = require('../../lib/curriculum-aliases');

function getStaticBoardAllowedSubjects(boardCode, boardName) {
	const code = (boardCode || '').toUpperCase();
	const name = (boardName || '').toLowerCase();

	if (code === 'KA_STATE' || name.includes('karnataka')) {
		return ['Mathematics', 'Science', 'Social Studies', 'Kannada', 'English', 'Hindi', 'Computer Science', 'Environmental Studies', 'Art & Craft'];
	}
	if (code === 'MH_STATE' || name.includes('maharashtra')) {
		return ['Mathematics', 'Science', 'Social Studies', 'Marathi', 'English', 'Hindi', 'Computer Science', 'Environmental Studies', 'Art & Craft'];
	}
	if (code === 'CBSE' || name.includes('cbse') || name.includes('central board')) {
		return ['Mathematics', 'Science', 'Social Studies', 'English', 'Hindi', 'Sanskrit', 'Computer Science', 'Environmental Studies', 'Art & Craft'];
	}
	if (code === 'ICSE' || name.includes('icse') || name.includes('indian certificate')) {
		return ['Mathematics', 'Science', 'Social Studies', 'English', 'Hindi', 'Computer Science', 'Environmental Studies', 'Art & Craft'];
	}
	return null;
}

// GET /api/signup/options
// Query params:
//   board_id (optional): numeric id in `boards` table
//   board (optional): board code or name string
//   grade / grade_level (optional): e.g. "Class 8" -> filters subjects to those active in board + grade
router.get('/', async (req, res) => {
	try {
		const [grades, boards, subjects, languages] = await Promise.all([
			prisma.grade_levels.findMany({}),
			prisma.boards.findMany({
				orderBy: { name: 'asc' },
			}),
			prisma.subjects.findMany({
				orderBy: { name: 'asc' },
			}),
			prisma.languages.findMany({
				orderBy: { name: 'asc' },
			}),
		]);

		grades.sort((a, b) => compareGradeNames(a.name, b.name));

		const boardIdParam = req.query.board_id ? parseInt(req.query.board_id, 10) : null;
		const boardQuery = typeof req.query.board === 'string' ? req.query.board.trim() : '';
		const gradeParam = typeof (req.query.grade || req.query.grade_level) === 'string'
			? String(req.query.grade || req.query.grade_level).trim()
			: '';

		let selectedBoard = null;
		if (boardIdParam && !Number.isNaN(boardIdParam)) {
			selectedBoard = boards.find((b) => b.id === boardIdParam) || null;
		} else if (boardQuery) {
			const qAliases = getBoardAliases(boardQuery).map((x) => x.toLowerCase());
			selectedBoard = boards.find(
				(b) => qAliases.includes(String(b.code || '').toLowerCase()) || qAliases.includes(String(b.name || '').toLowerCase())
			) || null;
		}

		let filteredGrades = grades.map((g) => g.name);
		let filteredSubjects = subjects;

		if (selectedBoard || boardQuery) {
			const boardSeed = selectedBoard ? `${selectedBoard.code || ''} ${selectedBoard.name || ''}` : boardQuery;
			const boardAliases = getBoardAliases(
				selectedBoard ? selectedBoard.name : boardQuery
			);
			const icseSelected = isIcseBoard(boardSeed);

			const boardGlobalSubjects = await prisma.global_subjects.findMany({
				where: { board: { in: boardAliases } },
				select: {
					id: true,
					name: true,
					grade: true,
					_count: { select: { chapters: true } },
					chapters: {
						where: {
							topics: {
								some: {
									AND: [
										{ textbook_content: { not: null } },
										{ textbook_content: { not: '' } },
									],
								},
							},
						},
						take: 1,
						select: { id: true },
					},
				},
			});

			const nonEmptyBoardRows = boardGlobalSubjects.filter((gs) => (gs._count?.chapters || 0) > 0);
			if (nonEmptyBoardRows.length > 0) {
				const gradeAliasSet = new Set(nonEmptyBoardRows.map((gs) => gs.grade.toLowerCase()));
				const matchedGradeNames = grades
					.map((g) => g.name)
					.filter((gName) => getGradeAliases(gName).some((alias) => gradeAliasSet.has(alias.toLowerCase())));
				if (matchedGradeNames.length > 0) {
					filteredGrades = matchedGradeNames;
				}
			}

			if (gradeParam) {
				const gradeAliasLower = new Set(getGradeAliases(gradeParam).map((x) => x.toLowerCase()));
				const gradeRows = nonEmptyBoardRows.filter((gs) => gradeAliasLower.has(gs.grade.toLowerCase()));

				if (gradeRows.length > 0) {
					// For ICSE classes with synced textbook_content (e.g. Class 8/9), exclude unsynced leftover subjects (e.g. Class 8 EVS #90)
					const syncedGradeRows = icseSelected
						? gradeRows.filter((gs) => (gs.chapters?.length || 0) > 0)
						: [];
					const activeRows = syncedGradeRows.length > 0 ? syncedGradeRows : gradeRows;
					const allowedLower = new Set(activeRows.map((gs) => gs.name.toLowerCase()));
					filteredSubjects = subjects.filter((s) => allowedLower.has(s.name.toLowerCase()));
				} else {
					const fallbackAllowed = getStaticBoardAllowedSubjects(selectedBoard?.code, selectedBoard?.name);
					if (fallbackAllowed) {
						filteredSubjects = subjects.filter((s) => fallbackAllowed.includes(s.name));
					}
				}
			} else if (nonEmptyBoardRows.length > 0) {
				const allowedLower = new Set(nonEmptyBoardRows.map((gs) => gs.name.toLowerCase()));
				filteredSubjects = subjects.filter((s) => allowedLower.has(s.name.toLowerCase()));
			} else {
				const fallbackAllowed = getStaticBoardAllowedSubjects(selectedBoard?.code, selectedBoard?.name);
				if (fallbackAllowed) {
					filteredSubjects = subjects.filter((s) => fallbackAllowed.includes(s.name));
				}
			}
		}

		return res.status(200).json({
			grades: filteredGrades,
			boards: boards.map((board) => ({
				id: board.id,
				code: board.code,
				name: board.code === 'STATE' ? 'State Board' : (board.code || board.name),
				description: board.description,
			})),
			subjects: filteredSubjects.map((subject) => ({
				id: subject.id,
				code: subject.code,
				name: subject.name,
				category: subject.category,
			})),
			languages: languages.map((language) => ({
				id: language.id,
				code: language.code,
				name: language.name,
				native_name: language.native_name,
				is_active: !!language.is_active,
			})),
		});
	} catch (err) {
		console.error('Error fetching signup options:', err);
		return res.status(500).json({ error: 'Server error while fetching signup options' });
	}
});

module.exports = router;
