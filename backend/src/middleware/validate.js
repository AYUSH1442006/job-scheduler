const { ApiError } = require("./errorHandler");

// Wraps a Zod schema; on failure raises a structured 400 with field-level detail.
function validate(schema, source = "body") {
  return (req, res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      return next(
        new ApiError(400, "Validation failed", "VALIDATION_ERROR", result.error.flatten())
      );
    }
    req[source] = result.data;
    next();
  };
}

module.exports = { validate };
