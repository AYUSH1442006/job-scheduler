const parser = require("cron-parser");

function nextRunFrom(cronExpr, fromDate = new Date()) {
  const interval = parser.parseExpression(cronExpr, { currentDate: fromDate });
  return interval.next().toDate();
}

module.exports = { nextRunFrom };
