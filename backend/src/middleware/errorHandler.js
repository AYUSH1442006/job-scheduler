const logger = require("../lib/logger");

// Centralized structured error handler. Every route calls next(err) on failure
// and lands here, guaranteeing a consistent { error: { message, code } } shape.
function errorHandler(err, req, res, next) {
  logger.error(err.message, { stack: err.stack, path: req.path });

  const status = err.status || 500;
  const body = {
    error: {
      message: status === 500 ? "Internal server error" : err.message,
      code: err.code || "INTERNAL_ERROR",
    },
  };
  if (err.details) body.error.details = err.details;
  res.status(status).json(body);
}

class ApiError extends Error {
  constructor(status, message, code, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

module.exports = { errorHandler, ApiError };
