import mongoose from 'mongoose';

const passwordResetChallengeSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    verifiedAt: { type: Date, default: null },
    consumedAt: { type: Date, default: null },
    // MongoDB deletes the document automatically after this time
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
  },
  { timestamps: true },
);

export const PasswordResetChallenge = mongoose.model(
  'PasswordResetChallenge',
  passwordResetChallengeSchema,
);
