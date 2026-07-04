/**
 * Job handler registry. Each handler receives (payload, context) and should
 * return a JSON-serializable result, or throw to trigger the retry pipeline.
 *
 * To make execution idempotent wherever possible, handlers that mutate
 * external state should key off `payload.idempotencyKey` /
 * `context.jobId` rather than re-doing side effects blindly on retry.
 */

async function sendEmail(payload) {
  await sleep(200 + Math.random() * 300);
  if (payload.simulateFailureRate && Math.random() < payload.simulateFailureRate) {
    throw new Error("SMTP timeout while sending email");
  }
  return { sent: true, to: payload.to };
}

async function generateReport(payload) {
  await sleep(500 + Math.random() * 500);
  if (payload.simulateFailureRate && Math.random() < payload.simulateFailureRate) {
    throw new Error("Report generation failed: upstream data source unavailable");
  }
  return { reportId: `rpt_${Date.now()}`, rows: payload.rows || 0 };
}

async function httpWebhook(payload) {
  await sleep(100 + Math.random() * 200);
  if (payload.simulateFailureRate && Math.random() < payload.simulateFailureRate) {
    throw new Error(`Webhook POST to ${payload.url} returned 503`);
  }
  return { delivered: true, url: payload.url };
}

async function noop(payload) {
  await sleep(50);
  return { echoed: payload };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const registry = {
  send_email: sendEmail,
  generate_report: generateReport,
  http_webhook: httpWebhook,
  noop,
};

function getHandler(type) {
  return registry[type] || noop;
}

module.exports = { getHandler };
