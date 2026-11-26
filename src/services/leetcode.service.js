const axios = require("axios");
const { config } = require("../config/env");
const { prisma } = require("../config/prisma");
const { encrypt, decrypt } = require("../utils/encryption");
const logger = require("../utils/logger");
const {
  CHALLENGE_TIME_ZONE,
  getDayBoundsInTimeZone,
  dateKeyForDatabaseDate,
} = require("../utils/challenge-date");

// LeetCode GraphQL API endpoint
const LEETCODE_GRAPHQL_URL = "https://leetcode.com/graphql/";

/**
 * GraphQL Query: Fetch recent AC submissions for a user
 * Inspired by: https://github.com/akarsh1995/leetcode-graphql-queries
 *
 * Returns: Recent accepted submissions with basic info
 * Note: Does NOT include difficulty in response
 */
const RECENT_SUBMISSIONS_QUERY = `
  query recentAcSubmissions($username: String!, $limit: Int!) {
    recentAcSubmissionList(username: $username, limit: $limit) {
      id
      title
      titleSlug
      timestamp
      statusDisplay
      lang
    }
  }
`;

/**
 * GraphQL Query: Fetch problem details including difficulty
 * Inspired by: https://github.com/akarsh1995/leetcode-graphql-queries
 *
 * Returns: Complete problem metadata including difficulty
 */
const PROBLEM_DETAILS_QUERY = `
  query questionData($titleSlug: String!) {
    question(titleSlug: $titleSlug) {
      questionId
      questionFrontendId
      title
      titleSlug
      difficulty
      likes
      dislikes
      isPaidOnly
      acRate
      topicTags {
        name
        slug
      }
    }
  }
`;

/**
 * GraphQL Query: Fetch user's submission calendar
 * Useful for getting submission counts by date
 */
const USER_CALENDAR_QUERY = `
  query userProfileCalendar($username: String!, $year: Int!) {
    matchedUser(username: $username) {
      userCalendar(year: $year) {
        activeYears
        streak
        totalActiveDays
        submissionCalendar
      }
    }
  }
`;

/**
 * GraphQL Query: Fetch detailed submissions with status
 * This query can be used for more granular submission data
 */
const USER_SUBMISSIONS_QUERY = `
  query userSubmissions($username: String!, $offset: Int!, $limit: Int!) {
    recentSubmissionList(username: $username, offset: $offset, limit: $limit) {
      title
      titleSlug
      timestamp
      statusDisplay
      lang
      runtime
      memory
    }
  }
`;

/**
 * Fetch LeetCode submissions for a user
 * @param {string} leetcodeUsername - LeetCode username
 * @param {Date} startDate - Start date for filtering
 * @param {Date} endDate - End date for filtering
 * @param {string} sessionData - Optional encrypted session data
 * @returns {Array} Array of submissions
 */
const fetchUserSubmissions = async (
  leetcodeUsername,
  sessionData = null,
  limit = 20
) => {
  try {
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0",
    };

    // If session data is provided, decrypt and add to headers
    if (sessionData) {
      try {
        const decryptedSession = decrypt(sessionData);
        const sessionObj = JSON.parse(decryptedSession);

        if (sessionObj.cookie) {
          headers["Cookie"] = sessionObj.cookie;
        }
        if (sessionObj.csrfToken) {
          headers["X-CSRFToken"] = sessionObj.csrfToken;
        }
      } catch (error) {
        logger.warn("Failed to decrypt session data:", error.message);
      }
    }

    // Fetch recent accepted submissions
    const response = await axios.post(
      config.leetcodeGraphqlUrl,
      {
        query: RECENT_SUBMISSIONS_QUERY,
        variables: {
          username: leetcodeUsername,
          limit,
        },
      },
      { headers, timeout: 10000 }
    );

    if (
      !response.data ||
      response.data.errors?.length ||
      !Array.isArray(response.data.data?.recentAcSubmissionList)
    ) {
      logger.warn(
        `LeetCode returned an incomplete submissions response for ${leetcodeUsername}`
      );
      throw new Error("LeetCode returned an incomplete submissions response");
    }

    const submissions = response.data.data.recentAcSubmissionList;
    const hasInvalidSubmission = submissions.some(
      (submission) =>
        !submission ||
        typeof submission.titleSlug !== "string" ||
        !submission.titleSlug ||
        typeof submission.timestamp !== "string" ||
        !/^\d+$/.test(submission.timestamp) ||
        submission.statusDisplay !== "Accepted"
    );
    if (hasInvalidSubmission) {
      logger.warn(
        `LeetCode returned invalid accepted-submission data for ${leetcodeUsername}`
      );
      throw new Error("LeetCode returned invalid accepted-submission data");
    }

    logger.debug(
      `Fetched ${submissions.length} submissions for ${leetcodeUsername}`
    );

    return submissions;
  } catch (error) {
    // Handle rate limiting or network errors gracefully
    if (error.response && error.response.status === 429) {
      logger.error("LeetCode API rate limit exceeded");
      throw new Error("Rate limit exceeded. Please try again later.");
    }

    logger.error("Error fetching LeetCode submissions:", error.message);
    throw new Error("Failed to fetch LeetCode submissions");
  }
};

/**
 * Parse submissions to extract difficulty and other metadata
 * Note: LeetCode API doesn't directly provide difficulty in submission data
 * This is a placeholder - in production, you might need to:
 * 1. Maintain a local cache of problem metadata
 * 2. Make additional API calls to fetch problem details
 * 3. Use web scraping (not recommended)
 *
 * @param {Array} submissions - Raw submissions from LeetCode
 * @returns {Array} Parsed submissions with metadata
 */
const parseSubmissions = async (submissions, sessionData = null) => {
  const parsedSubmissions = [];

  for (const sub of submissions) {
    let difficulty = "Unknown";

    try {
      const metadata = await fetchProblemMetadata(sub.titleSlug, sessionData);
      if (metadata && metadata.difficulty) {
        difficulty = metadata.difficulty;
      }
    } catch (error) {
      logger.warn(
        `Failed to resolve difficulty for ${sub.titleSlug}:`,
        error.message
      );
    }

    parsedSubmissions.push({
      id: sub.id,
      title: sub.title,
      titleSlug: sub.titleSlug,
      timestamp: new Date(parseInt(sub.timestamp) * 1000),
      status: sub.statusDisplay,
      language: sub.lang,
      difficulty,
    });
  }

  return parsedSubmissions;
};

/**
 * Get or fetch LeetCode session for a user
 * @param {string} userId - User ID
 * @returns {string|null} Encrypted session data or null
 */
const getUserSessionDetails = async (userId) => {
  const session = await prisma.leetCodeSession.findFirst({
    where: {
      userId,
      isActive: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: {
      lastUsedAt: "desc",
    },
  });

  if (!session) {
    return null;
  }

  await prisma.leetCodeSession.update({
    where: { id: session.id },
    data: { lastUsedAt: new Date() },
  });

  return session;
};

const getUserSession = async (userId) => {
  const session = await getUserSessionDetails(userId);
  return session ? session.sessionData : null;
};

/**
 * Store LeetCode session for a user (encrypted)
 * @param {string} userId - User ID
 * @param {Object} sessionData - Session data to store
 * @param {Date} expiresAt - Optional expiration date
 * @returns {Object} Created session record
 */
const storeUserSession = async (userId, sessionData, expiresAt = null) => {
  const encryptedData = encrypt(JSON.stringify(sessionData));

  // Deactivate old sessions
  await prisma.leetCodeSession.updateMany({
    where: { userId },
    data: { isActive: false },
  });

  // Create new session
  const session = await prisma.leetCodeSession.create({
    data: {
      userId,
      sessionData: encryptedData,
      csrfToken: sessionData.csrfToken ? encrypt(sessionData.csrfToken) : null,
      expiresAt,
    },
  });

  logger.info(`LeetCode session stored for user: ${userId}`);

  return session;
};

/**
 * Fetch submissions for a specific date (helper function)
 *
 * LeetCode's API only exposes a "recent submissions" list, not a date-scoped
 * endpoint, so we fetch a larger recent batch and filter it down to the
 * requested day ourselves using each submission's unix timestamp. Without
 * this filter, any accepted submission ever made by the user (even from
 * before the challenge started) would count toward every day's requirement.
 *
 * @param {string} leetcodeUsername - LeetCode username
 * @param {Date} date - Date to fetch submissions for (day boundary is used,
 *                       time-of-day is ignored)
 * @param {string} sessionData - Optional session data
 * @returns {Array} Submissions whose accepted timestamp falls within [date 00:00, date 23:59:59]
 */
const fetchSubmissionsForDate = async (
  leetcodeUsername,
  date,
  sessionData = null
) => {
  // Fetch a wider recent window since a very active day could push older
  // same-day submissions past a small "recent" cutoff.
  const recentSubmissions = await fetchUserSubmissions(
    leetcodeUsername,
    sessionData,
    100
  );

  const dateKey = dateKeyForDatabaseDate(date);
  const { start: dayStart, end: dayEnd } = getDayBoundsInTimeZone(
    dateKey,
    CHALLENGE_TIME_ZONE
  );

  const dayStartSec = Math.floor(dayStart.getTime() / 1000);
  const dayEndSec = Math.floor(dayEnd.getTime() / 1000);

  const submissionsForDate = recentSubmissions.filter((sub) => {
    const ts = parseInt(sub.timestamp, 10);
    return ts >= dayStartSec && ts < dayEndSec;
  });

  logger.debug(
    `${leetcodeUsername}: ${submissionsForDate.length}/${recentSubmissions.length} recent submissions fall on ${dateKey} (${CHALLENGE_TIME_ZONE})`
  );

  return submissionsForDate;
};

const fetchAcceptedSubmissionsForCalendarDate = async (
  leetcodeUsername,
  date,
  sessionData = null
) => {
  const recentSubmissions = await fetchUserSubmissions(
    leetcodeUsername,
    sessionData,
    100
  );

  const { start: dayStart, end: dayEnd } = getDayBoundsInTimeZone(
    date,
    CHALLENGE_TIME_ZONE
  );

  const dayStartSec = Math.floor(dayStart.getTime() / 1000);
  const dayEndSec = Math.floor(dayEnd.getTime() / 1000);

  return recentSubmissions.filter((submission) => {
    const timestamp = Number(submission.timestamp);
    return timestamp >= dayStartSec && timestamp < dayEndSec;
  });
};

/**
 * Core function to make GraphQL requests to LeetCode
 * Handles session cookies, CSRF tokens, and error handling
 *
 * @param {string} query - GraphQL query string
 * @param {Object} variables - Query variables
 * @param {string|null} sessionData - Encrypted session data
 * @returns {Promise<Object>} GraphQL response data
 */
const fetchLeetCodeData = async (query, variables, sessionData = null) => {
  try {
    // Prepare headers
    const headers = {
      "Content-Type": "application/json",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: "https://leetcode.com/",
      Origin: "https://leetcode.com",
    };

    // Add session cookies if provided (for authenticated requests)
    if (sessionData) {
      try {
        const decryptedSession = decrypt(sessionData);
        const sessionObj = JSON.parse(decryptedSession);

        if (sessionObj.cookie) {
          headers["Cookie"] = sessionObj.cookie;
        }
        if (sessionObj.csrfToken) {
          headers["X-CSRFToken"] = sessionObj.csrfToken;
          headers["X-Requested-With"] = "XMLHttpRequest";
        }
      } catch (error) {
        logger.warn("Failed to decrypt session data:", error.message);
      }
    }

    // Make GraphQL request
    const response = await axios.post(
      config.leetcodeGraphqlUrl || "https://leetcode.com/graphql/",
      { query, variables },
      { headers, timeout: 15000 }
    );

    // Check for GraphQL errors
    if (response.data.errors) {
      logger.error("GraphQL errors:", response.data.errors);
      throw new Error(`GraphQL Error: ${response.data.errors[0].message}`);
    }

    if (!response.data || !response.data.data) {
      logger.warn("No data returned from LeetCode GraphQL");
      return null;
    }

    return response.data.data;
  } catch (error) {
    // Enhanced error handling
    if (error.response) {
      const status = error.response.status;
      if (status === 429) {
        throw new Error("Rate limit exceeded. Please try again later.");
      } else if (status === 401 || status === 403) {
        throw new Error("Authentication failed. Session may be expired.");
      } else if (status === 404) {
        throw new Error("Resource not found.");
      }
    }

    if (error.code === "ECONNABORTED") {
      throw new Error("Request timeout.");
    }

    logger.error("Error fetching LeetCode data:", error.message);
    throw error;
  }
};

/**
 * Fetch problem metadata (including difficulty) from cache or LeetCode API
 * Uses local cache to minimize API calls
 *
 * @param {string} titleSlug - Problem title slug (e.g., "two-sum")
 * @param {string|null} sessionData - Optional session data
 * @returns {Promise<Object>} Problem metadata including difficulty
 */
const fetchProblemMetadata = async (titleSlug, sessionData = null) => {
  let cachedProblem = null;
  try {
    // Check cache first (if data is less than 7 days old)
    cachedProblem = await prisma.problemMetadata.findUnique({
      where: { titleSlug },
    });

    const cacheExpiryDays = 7;
    const now = new Date();

    if (cachedProblem) {
      const daysSinceUpdate =
        (now - cachedProblem.lastFetchedAt) / (1000 * 60 * 60 * 24);

      if (daysSinceUpdate < cacheExpiryDays) {
        logger.debug(`Using cached metadata for problem: ${titleSlug}`);
        return cachedProblem;
      }
    }

    // Fetch from LeetCode API
    logger.debug(`Fetching fresh metadata for problem: ${titleSlug}`);

    const data = await fetchLeetCodeData(
      PROBLEM_DETAILS_QUERY,
      { titleSlug },
      sessionData
    );

    if (!data || !data.question) {
      logger.warn(`No problem data found for: ${titleSlug}`);
      return cachedProblem || null;
    }

    const problem = data.question;

    // Extract topic tags
    const topicTags = problem.topicTags
      ? problem.topicTags.map((tag) => tag.name)
      : [];

    // Prepare metadata object
    const metadata = {
      titleSlug: problem.titleSlug,
      questionId: problem.questionId,
      title: problem.title,
      difficulty: problem.difficulty,
      acRate: problem.acRate ? parseFloat(problem.acRate) : null,
      likes: problem.likes || 0,
      dislikes: problem.dislikes || 0,
      isPaidOnly: problem.isPaidOnly || false,
      topicTags,
      lastFetchedAt: now,
    };

    // Upsert to cache
    const savedMetadata = await prisma.problemMetadata.upsert({
      where: { titleSlug },
      update: { ...metadata, updatedAt: now },
      create: metadata,
    });

    logger.info(
      `Cached metadata for problem: ${titleSlug} (${problem.difficulty})`
    );

    return savedMetadata;
  } catch (error) {
    logger.error(`Failed to fetch metadata for ${titleSlug}:`, error.message);
    return cachedProblem || null;
  }
};

/**
 * Enrich submissions with problem metadata (difficulty, etc.)
 *
 * @param {Array} submissions - Raw submissions from LeetCode
 * @param {string|null} sessionData - Optional session data
 * @returns {Promise<Array>} Enriched submissions with difficulty
 */
const enrichSubmissionsWithMetadata = async (
  submissions,
  sessionData = null
) => {
  const enrichedSubmissions = [];

  for (const submission of submissions) {
    try {
      const metadata = await fetchProblemMetadata(
        submission.titleSlug,
        sessionData
      );

      enrichedSubmissions.push({
        id: submission.id,
        title: submission.title,
        titleSlug: submission.titleSlug,
        timestamp: new Date(parseInt(submission.timestamp) * 1000),
        status: submission.statusDisplay,
        language: submission.lang,
        difficulty: metadata ? metadata.difficulty : "Unknown",
        questionId: metadata ? metadata.questionId : null,
        isPaidOnly: metadata ? metadata.isPaidOnly : false,
        topicTags: metadata ? metadata.topicTags : [],
      });
    } catch (error) {
      logger.warn(
        `Failed to enrich submission ${submission.titleSlug}:`,
        error.message
      );
      enrichedSubmissions.push({
        id: submission.id,
        title: submission.title,
        titleSlug: submission.titleSlug,
        timestamp: new Date(parseInt(submission.timestamp) * 1000),
        status: submission.statusDisplay,
        language: submission.lang,
        difficulty: "Unknown",
      });
    }
  }

  return enrichedSubmissions;
};

/**
 * Validate if a session is still working
 *
 * @param {string} sessionData - Encrypted session data
 * @returns {Promise<boolean>} True if session is valid
 */
const validateSession = async (sessionData, leetcodeUsername) => {
  try {
    if (!sessionData || !leetcodeUsername || !String(leetcodeUsername).trim()) {
      logger.warn("Session validation skipped: missing session data or username");
      return false;
    }

    const data = await fetchLeetCodeData(
      USER_CALENDAR_QUERY,
      { username: leetcodeUsername, year: new Date().getFullYear() },
      sessionData
    );

    return !!data;
  } catch (error) {
    logger.warn("Session validation failed:", error.message);
    return false;
  }
};

/**
 * Invalidate (deactivate) a user's LeetCode session
 *
 * @param {string} userId - User ID
 */
const invalidateUserSession = async (userId) => {
  await prisma.leetCodeSession.updateMany({
    where: { userId },
    data: { isActive: false },
  });
  logger.info(`Invalidated LeetCode session for user: ${userId}`);
};

/**
 * Fetch user profile statistics from LeetCode
 *
 * @param {string} username - LeetCode username
 * @param {string|null} sessionData - Optional session data
 * @returns {Promise<Object>} User statistics
 */
const fetchUserProfile = async (username, sessionData = null) => {
  try {
    const currentYear = new Date().getFullYear();
    const data = await fetchLeetCodeData(
      USER_CALENDAR_QUERY,
      { username, year: currentYear },
      sessionData
    );

    if (!data || !data.matchedUser) {
      throw new Error("User not found");
    }

    const calendar = data.matchedUser.userCalendar;
    const activeYears = calendar.activeYears || [];
    const historicCalendars = [];
    const historicYears = activeYears.filter((year) => year !== currentYear);

    for (let offset = 0; offset < historicYears.length; offset += 4) {
      const yearBatch = historicYears.slice(offset, offset + 4);
      const calendars = await Promise.all(
        yearBatch.map(async (year) => {
          const yearData = await fetchLeetCodeData(
            USER_CALENDAR_QUERY,
            { username, year },
            sessionData
          );
          const yearCalendar = yearData?.matchedUser?.userCalendar;
          if (!yearCalendar) {
            throw new Error(`Could not retrieve LeetCode calendar for ${year}`);
          }
          return yearCalendar.submissionCalendar
            ? JSON.parse(yearCalendar.submissionCalendar)
            : {};
        })
    );
    historicCalendars.push(...calendars);
    }

    const submissionCalendar = calendar.submissionCalendar
      ? JSON.parse(calendar.submissionCalendar)
      : {};
    historicCalendars.forEach((yearCalendar) =>
      Object.assign(submissionCalendar, yearCalendar)
    );

    return {
      username,
      streak: calendar.streak || 0,
      totalActiveDays: calendar.totalActiveDays || 0,
      activeYears,
      submissionCalendar,
    };
  } catch (error) {
    logger.error(`Failed to fetch profile for ${username}:`, error.message);
    throw error;
  }
};

module.exports = {
  // Core functions
  fetchLeetCodeData,
  fetchUserSubmissions,
  fetchSubmissionsForDate,
  fetchAcceptedSubmissionsForCalendarDate,
  fetchProblemMetadata,
  enrichSubmissionsWithMetadata,
  parseSubmissions,

  // Session management
  getUserSession,
  getUserSessionDetails,
  storeUserSession,
  validateSession,
  invalidateUserSession,

  // Additional features
  fetchUserProfile,

  // GraphQL queries (exported for reference/testing)
  RECENT_SUBMISSIONS_QUERY,
  PROBLEM_DETAILS_QUERY,
  USER_CALENDAR_QUERY,
  USER_SUBMISSIONS_QUERY,
};
