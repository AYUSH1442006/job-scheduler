/**
 * Computes the delay (in seconds) before the next retry attempt, given a
 * retry policy and the attempt number that just failed (1-indexed).
 */
function computeRetryDelaySec(policy, attemptNo) {
  if (!policy) return 30; // sane default if no policy attached
  const { strategy, baseDelaySec, maxDelaySec, multiplier } = policy;

  let delay;
  switch (strategy) {
    case "FIXED":
      delay = baseDelaySec;
      break;
    case "LINEAR":
      delay = baseDelaySec + attemptNo * multiplier;
      break;
    case "EXPONENTIAL":
    default:
      delay = baseDelaySec * Math.pow(multiplier, attemptNo - 1);
      break;
  }
  return Math.min(delay, maxDelaySec);
}

module.exports = { computeRetryDelaySec };
