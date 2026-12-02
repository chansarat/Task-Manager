/**
 * @fileoverview 100% Private Local Task Lookup Assistant (Vanilla JavaScript).
 *
 * Answers user questions about their own saved tasks (urgent tasks, overdue
 * items, due today/tomorrow, pending/completed counts, classifications, and
 * progress) directly in the browser without sending any task data to external
 * servers or Gemini APIs.
 */

import {
  calculateTaskMetrics,
  formatDueSchedule,
  getLocalTodayDateString,
  getTaskUrgencyTier,
  sortTasksForDisplay,
} from "./taskHelpers.js";

const PRIVACY_FOOTER =
  "\n\n(Answered locally in your browser — your task list stayed private and was not sent externally.)";

const MAX_LISTED_TASKS = 12;

/**
 * Formats a single task into a concise plain-text bullet line.
 */
function formatTaskLine(task) {
  const tier = getTaskUrgencyTier(task);
  let urgencyTag = "";
  if (task.status === "pending") {
    if (tier === 0) urgencyTag = " [Urgent · Overdue]";
    else if (tier === 1) urgencyTag = " [Urgent · Due today]";
    else if (tier === 2) urgencyTag = " [Urgent · Due tomorrow]";
  } else {
    urgencyTag = " [Completed]";
  }

  const schedule = formatDueSchedule(task.dueDate, task.dueTime);
  return `• ${task.title} (${task.classification} — ${schedule})${urgencyTag}`;
}

/**
 * Formats an array of tasks with a heading and safe item cap.
 */
function formatTaskListReply(heading, tasks, emptyMessage) {
  if (tasks.length === 0) {
    return `${emptyMessage}${PRIVACY_FOOTER}`;
  }

  const visible = tasks.slice(0, MAX_LISTED_TASKS).map(formatTaskLine);
  const remainder = tasks.length - visible.length;
  const lines = [heading, ...visible];

  if (remainder > 0) {
    lines.push(`...and ${remainder} more in your Task Workspace.`);
  }

  return `${lines.join("\n")}${PRIVACY_FOOTER}`;
}

/**
 * Detects whether a user question is asking to read/summarize their own saved
 * tasks rather than asking for general productivity advice.
 */
function isLocalTaskQuery(normalized, classifications) {
  const hasAdviceIntent =
    /\b(how should i|how do i|how can i|how to|tips|advice|strategy|routine|checklist|template|break down a|explain|why)\b/.test(
      normalized
    );

  const hasExplicitPersonalTarget =
    /\b(my tasks?|my to-?dos?|my list|my schedule|my progress|my pending|my completed|my urgent|my overdue|show me|list my|check my|find my|get my|do i have|what do i have|how many)\b/.test(
      normalized
    );

  if (hasAdviceIntent && !hasExplicitPersonalTarget) {
    return false;
  }

  if (hasExplicitPersonalTarget) {
    return true;
  }

  const hasDirectTaskLookupPhrase =
    /\b(urgent tasks?|overdue tasks?|pending tasks?|completed tasks?|tasks? due|due today|due tomorrow|task summary|task progress|what('?s| is) due|what tasks?|which tasks?|recycle bin)\b/.test(
      normalized
    );

  if (hasDirectTaskLookupPhrase) {
    return true;
  }

  const mentionsClassification = (classifications || []).some((cat) => {
    const escaped = cat.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(normalized);
  });

  return mentionsClassification && /\btasks?\b/.test(normalized);
}

/**
 * Answers a local task-list question using the current in-browser workspace,
 * or returns `null` when the question should be handled by the AI Helper API.
 *
 * @param {string} rawQuestion
 * @param {{ tasks: Array<object>, recycleBin: Array<object>, classifications: Array<string> }} workspace
 * @returns {string | null}
 */
export function answerLocalTaskQuery(rawQuestion, workspace) {
  const normalized = String(rawQuestion || "").trim().toLowerCase();
  if (!normalized) return null;

  const tasks = Array.isArray(workspace?.tasks) ? workspace.tasks : [];
  const recycleBin = Array.isArray(workspace?.recycleBin) ? workspace.recycleBin : [];
  const classifications = Array.isArray(workspace?.classifications)
    ? workspace.classifications
    : [];

  if (!isLocalTaskQuery(normalized, classifications)) {
    return null;
  }

  const sortedAll = sortTasksForDisplay(tasks);
  const pendingTasks = sortedAll.filter((t) => t.status === "pending");
  const completedTasks = sortedAll.filter((t) => t.status === "completed");
  const metrics = calculateTaskMetrics(tasks);
  const today = getLocalTodayDateString();

  // Recycle Bin lookup
  if (/\brecycle bin\b|\bdeleted tasks?\b/.test(normalized)) {
    return formatTaskListReply(
      `Recycle Bin (${recycleBin.length} ${recycleBin.length === 1 ? "item" : "items"}):`,
      recycleBin.map((item) => ({ ...item, status: item.status || "pending" })),
      "Your Recycle Bin is currently empty."
    );
  }

  // Classification-specific lookup
  const matchedCategory = classifications.find((cat) => {
    const escaped = cat.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(normalized);
  });

  if (matchedCategory) {
    let scoped = sortedAll.filter(
      (t) => t.classification.toLowerCase() === matchedCategory.toLowerCase()
    );
    if (/\bpending\b/.test(normalized)) {
      scoped = scoped.filter((t) => t.status === "pending");
    } else if (/\bcompleted\b|\bdone\b/.test(normalized)) {
      scoped = scoped.filter((t) => t.status === "completed");
    } else if (/\burgent\b|\boverdue\b/.test(normalized)) {
      scoped = scoped.filter((t) => getTaskUrgencyTier(t) <= 2);
    }

    return formatTaskListReply(
      `${matchedCategory} tasks (${scoped.length}):`,
      scoped,
      `You have no matching tasks in "${matchedCategory}".`
    );
  }

  // Overdue lookup
  if (/\boverdue\b|\bpast due\b|\bmissed\b|\blate\b/.test(normalized)) {
    const overdue = pendingTasks.filter((t) => getTaskUrgencyTier(t) === 0);
    return formatTaskListReply(
      `Overdue pending tasks (${overdue.length}):`,
      overdue,
      "Great news — you have 0 overdue tasks right now."
    );
  }

  // Tomorrow lookup
  if (/\btomorrow\b/.test(normalized)) {
    const tomorrowTasks = pendingTasks.filter((t) => getTaskUrgencyTier(t) === 2);
    return formatTaskListReply(
      `Pending tasks due tomorrow (${tomorrowTasks.length}):`,
      tomorrowTasks,
      "You have 0 pending tasks due tomorrow."
    );
  }

  // Urgent / Today lookup
  if (/\burgent\b|\bpriority\b|\bpriorities\b|\bimmediate\b/.test(normalized)) {
    if (/\btoday\b/.test(normalized)) {
      const urgentToday = pendingTasks.filter((t) => getTaskUrgencyTier(t) <= 1);
      return formatTaskListReply(
        `Urgent tasks for today — Overdue & Due Today (${urgentToday.length}):`,
        urgentToday,
        "You have 0 overdue tasks or pending tasks due today."
      );
    }

    const allUrgent = pendingTasks.filter((t) => getTaskUrgencyTier(t) <= 2);
    return formatTaskListReply(
      `All urgent pending tasks — Overdue, Today & Tomorrow (${allUrgent.length}):`,
      allUrgent,
      "You have 0 urgent tasks right now (nothing overdue or due today/tomorrow)."
    );
  }

  if (/\btoday\b/.test(normalized)) {
    const dueToday = pendingTasks.filter((t) => t.dueDate === today);
    const overdueCount = pendingTasks.filter((t) => getTaskUrgencyTier(t) === 0).length;
    const extraNote =
      overdueCount > 0
        ? `\n(Note: You also have ${overdueCount} overdue ${
            overdueCount === 1 ? "task" : "tasks"
          } — ask "show overdue tasks" to list them.)`
        : "";

    const reply = formatTaskListReply(
      `Pending tasks due today (${dueToday.length}):`,
      dueToday,
      "You have 0 pending tasks scheduled for today."
    );
    return extraNote ? reply.replace(PRIVACY_FOOTER, `${extraNote}${PRIVACY_FOOTER}`) : reply;
  }

  if (/\bupcoming\b|\bfuture\b/.test(normalized)) {
    const upcoming = pendingTasks.filter((t) => t.dueDate > today);
    return formatTaskListReply(
      `Upcoming pending tasks (${upcoming.length}):`,
      upcoming,
      "You have 0 upcoming scheduled tasks."
    );
  }

  // Progress / Summary / Counts
  if (/\bprogress\b|\bsummary\b|\bstats\b|\bstatistics\b|\bhow many\b/.test(normalized)) {
    const urgentCount = pendingTasks.filter((t) => getTaskUrgencyTier(t) <= 2).length;
    const overdueCount = pendingTasks.filter((t) => getTaskUrgencyTier(t) === 0).length;

    const lines = [
      "Your current task summary:",
      `• Total Tasks: ${metrics.total}`,
      `• Pending Tasks: ${metrics.pending} (${urgentCount} urgent, ${overdueCount} overdue)`,
      `• Completed Tasks: ${metrics.completed}`,
      `• Overall Progress: ${metrics.progressPercentage}% (${metrics.completed}/${metrics.total})`,
    ];

    return `${lines.join("\n")}${PRIVACY_FOOTER}`;
  }

  // Pending / Completed / All tasks
  if (/\bpending\b|\bremaining\b|\bunfinished\b/.test(normalized)) {
    return formatTaskListReply(
      `Pending tasks (${pendingTasks.length}):`,
      pendingTasks,
      "You have 0 pending tasks right now."
    );
  }

  if (/\bcompleted\b|\bfinished\b|\bdone\b/.test(normalized)) {
    return formatTaskListReply(
      `Completed tasks (${completedTasks.length}):`,
      completedTasks,
      "You have 0 completed tasks right now."
    );
  }

  return formatTaskListReply(
    `Your tasks (${sortedAll.length} total — ${metrics.pending} pending, ${metrics.completed} completed):`,
    sortedAll,
    "Your task list is currently empty."
  );
}
