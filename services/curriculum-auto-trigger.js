const prisma = require('../lib/prisma');
const { ensureGlobalCurriculum, enrollUserInSubject } = require('./global-curriculum-pipeline');
const { getBoardAliases, getGradeAliases } = require('../lib/curriculum-aliases');

/**
 * Handle user signup and enroll into global curriculum
 */
async function handleUserSignup(userId) {
  try {
    console.log(`Setting up global curriculum enrollment for new user: ${userId}`);

    // Get user details
    const user = await prisma.users.findUnique({
      where: { user_id: userId }
    });

    if (!user) {
      throw new Error(`User ${userId} not found`);
    }

    const gradeLevel = user.grade_level;
    const board = user.board;

    if (!gradeLevel || !board) {
      console.log(`User ${userId} has incomplete profile, skipping content generation setup`);
      return {
        success: false,
        message: 'User profile incomplete. Grade level and board are required.'
      };
    }

    // Get user's subjects (check user_subject_enrollments or subjects table)
    let subjectNames = [];

    // Check if user has legacy subjects array
    if (user.subjects && user.subjects.length > 0) {
      const subjectRecords = await prisma.subjects.findMany({
        where: {
          OR: [
            { code: { in: user.subjects } },
            { name: { in: user.subjects } }
          ]
        },
        select: { name: true, code: true, category: true }
      });
      subjectNames = subjectRecords;
    }

    // Fallback: check deprecated user_subjects table
    if (subjectNames.length === 0) {
      const userSubjects = await prisma.user_subjects.findMany({
        where: { user_id: userId },
        include: {
          subjects: {
            select: { id: true, name: true, code: true, category: true }
          }
        }
      });
      subjectNames = userSubjects.map(us => us.subjects).filter(Boolean);
    }

    if (subjectNames.length === 0) {
      console.log(`User ${userId} has no subjects, skipping content generation setup`);
      return {
        success: false,
        message: 'User has no subjects assigned.'
      };
    }

    const enrolledStatuses = [];

    for (const sub of subjectNames) {
      try {
        // 1. Find or create global_subject in DB
        let globalSubject = await prisma.global_subjects.findUnique({
          where: {
            board_grade_name: {
              board: board,
              grade: gradeLevel,
              name: sub.name
            }
          }
        });

        if (!globalSubject) {
          // Match known board ("ICSE" / "Indian Certificate...") and grade ("Class 8" / "Grade 8") variants
          const boardAliases = getBoardAliases(board);
          const gradeAliases = getGradeAliases(gradeLevel);
          globalSubject = await prisma.global_subjects.findFirst({
            where: {
              name: { equals: sub.name, mode: 'insensitive' },
              board: { in: boardAliases },
              grade: { in: gradeAliases }
            }
          });
        }

        // If globalSubject does not exist, create the subject shell in database so it's in the catalog
        if (!globalSubject) {
          globalSubject = await prisma.global_subjects.create({
            data: {
              board: board,
              grade: gradeLevel,
              name: sub.name,
              code: sub.code || sub.name.toLowerCase().replace(/\s+/g, '_'),
              category: sub.category || 'Academics'
            }
          });
          console.log(`✓ Created global subject shell for: ${board} | ${gradeLevel} | ${sub.name} (ID: ${globalSubject.id})`);
        }

        // 2. Enroll user in global subject
        await enrollUserInSubject(userId, globalSubject.id);

        enrolledStatuses.push({
          subject: sub.name,
          globalSubjectId: globalSubject.id
        });

        console.log(`✓ Enrolled user ${userId} in global subject: ${sub.name}`);
      } catch (subErr) {
        console.error(`Error enrolling user ${userId} in ${sub.name}:`, subErr.message);
      }
    }

    console.log(`Global curriculum setup complete for user ${userId}. Enrolled in ${enrolledStatuses.length} subject(s).`);

    return {
      success: true,
      message: `Enrolled in ${enrolledStatuses.length} subject(s)`,
      statuses: enrolledStatuses
    };

  } catch (error) {
    console.error('Error in handleUserSignup:', error);
    throw error;
  }
}

/**
 * Handle profile update and create pending content generation records for new subjects
 */
async function handleProfileUpdate(userId, updateData) {
  try {
    return await handleUserSignup(userId);
  } catch (error) {
    console.error('Error in handleProfileUpdate:', error);
    throw error;
  }
}

module.exports = {
  handleUserSignup,
  handleProfileUpdate
};


