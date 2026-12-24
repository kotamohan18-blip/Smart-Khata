import mongoose from 'mongoose';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      minlength: [2, 'Name must be at least 2 characters long'],
      maxlength: [100, 'Name cannot exceed 100 characters'],
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, 'Please provide a valid email address'],
    },
    phone: {
      type: String,
      required: [
        function requiredPhone() {
          return !this.googleSub;
        },
        'Phone number is required',
      ],
      trim: true,
      match: [
        INDIAN_MOBILE_REGEX,
        'Phone number must be a valid 10-digit Indian mobile number starting with 6-9',
      ],
    },
    passwordHash: {
      type: String,
      required: [
        function requiredPasswordHash() {
          return !this.googleSub;
        },
        'Password hash is required',
      ],
      select: false,
    },
    role: {
      type: String,
      required: true,
      enum: ['shopkeeper'],
      default: 'shopkeeper',
    },
    googleSub: {
      type: String,
      trim: true,
      minlength: [1, 'googleSub cannot be empty'],
    },
    googleEmail: {
      type: String,
      trim: true,
      lowercase: true,
      match: [EMAIL_REGEX, 'Please provide a valid Google email address'],
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    recoveryEmail: {
      type: String,
      trim: true,
      lowercase: true,
      match: [EMAIL_REGEX, 'Please provide a valid recovery email address'],
    },
    recoveryEmailVerified: {
      type: Boolean,
      default: false,
    },
    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
  }
);

// Partial unique index: a Google subject identifier can be linked to at most
// one user, while multiple users without googleSub are allowed.
userSchema.index(
  { googleSub: 1 },
  {
    unique: true,
    partialFilterExpression: { googleSub: { $type: 'string' } },
  }
);

// Partial unique index: a recoveryEmail can belong to at most one user, while
// intentionally remaining allowed to equal another user's primary email.
userSchema.index(
  { recoveryEmail: 1 },
  {
    unique: true,
    partialFilterExpression: { recoveryEmail: { $type: 'string' } },
  }
);

userSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.passwordHash;
    return ret;
  },
});

const User = mongoose.model('User', userSchema);

export default User;
