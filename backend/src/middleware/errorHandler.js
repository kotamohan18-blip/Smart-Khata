export const errorHandler = (err, req, res, next) => {
  // CORS rejection
  if (err.name === 'CorsError' || err.status === 403) {
    return res.status(403).json({
      error: 'Origin not allowed by CORS policy',
    });
  }

  // Oversized request payload
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({
      error: 'Request payload is too large',
    });
  }

  // Invalid JSON request body
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON in request body' });
  }

  // MongoDB duplicate key errors (11000)
  if (err.code === 11000) {
    const keyPattern = err.keyPattern || {};

    if (keyPattern.email) {
      return res.status(409).json({
        error: 'An account with this email already exists',
      });
    }

    if (keyPattern.googleSub) {
      return res.status(409).json({
        error: 'This Google account is already linked to another user',
      });
    }

    if (keyPattern.recoveryEmail) {
      return res.status(409).json({
        error: 'This recovery email is already in use by another account',
      });
    }

    if (keyPattern.shopId && keyPattern.phone) {
      return res.status(409).json({
        error: 'A customer with this phone number already exists in this shop',
      });
    }

    if (keyPattern.ownerId) {
      return res.status(409).json({
        error: 'A shop already exists for this account',
      });
    }

    if (keyPattern.transactionId) {
      return res.status(409).json({
        error: 'Could not generate a unique transaction ID. Please try again.',
      });
    }

    if (keyPattern.paymentId) {
      return res.status(409).json({
        error: 'Could not generate a unique payment ID. Please try again.',
      });
    }

    if (keyPattern.shopId && keyPattern.idempotencyKey) {
      return res.status(409).json({
        error: 'Duplicate payment request detected',
      });
    }

    return res.status(409).json({
      error: 'A record with this unique value already exists',
    });
  }

  // JWT verification errors
  if (err.name === 'TokenExpiredError') {
    return res.status(401).json({
      error: 'Authentication token has expired. Please log in again.',
    });
  }

  if (err.name === 'JsonWebTokenError' || err.name === 'NotBeforeError') {
    return res.status(401).json({
      error: 'Invalid authentication token.',
    });
  }

  // Mongoose validation errors
  if (err.name === 'ValidationError') {
    const details = Object.values(err.errors).map((e) => e.message);
    return res.status(400).json({
      error: 'Validation failed',
      details,
    });
  }

  // Mongoose invalid ObjectId / cast errors
  if (err.name === 'CastError') {
    return res.status(400).json({
      error: `Invalid value for field '${err.path}'`,
    });
  }

  // MongoDB connection / availability errors
  if (
    err.name === 'MongooseServerSelectionError' ||
    err.name === 'MongoNetworkError'
  ) {
    return res.status(503).json({
      error: 'Database is currently unavailable. Please try again later.',
    });
  }

  // Log only sanitized error name/message; never log full err objects, headers, or credentials.
  console.error(
    `Unhandled error [${err?.name || 'Error'}]: ${err?.message || 'Unknown error'}`
  );
  return res.status(500).json({
    error: 'Internal server error',
  });
};
