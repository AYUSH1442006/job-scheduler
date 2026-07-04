const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { z } = require("zod");
const prisma = require("../db");
const { validate } = require("../middleware/validate");
const { ApiError } = require("../middleware/errorHandler");

const router = express.Router();

const registerSchema = z.object({
  orgName: z.string().min(2),
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(8),
});

// Registers a brand new organization plus its first (admin) user.
router.post("/register", validate(registerSchema), async (req, res, next) => {
  try {
    const { orgName, name, email, password } = req.body;

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) throw new ApiError(409, "Email already in use", "EMAIL_TAKEN");

    const passwordHash = await bcrypt.hash(password, 10);

    const org = await prisma.organization.create({
      data: {
        name: orgName,
        users: {
          create: { name, email, passwordHash, role: "ADMIN" },
        },
      },
      include: { users: true },
    });

    const user = org.users[0];
    const token = signToken(user);
    res.status(201).json({ token, user: sanitize(user) });
  } catch (err) {
    next(err);
  }
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

router.post("/login", validate(loginSchema), async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw new ApiError(401, "Invalid credentials", "INVALID_CREDENTIALS");

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) throw new ApiError(401, "Invalid credentials", "INVALID_CREDENTIALS");

    const token = signToken(user);
    res.json({ token, user: sanitize(user) });
  } catch (err) {
    next(err);
  }
});

function signToken(user) {
  return jwt.sign(
    { id: user.id, orgId: user.orgId, role: user.role, email: user.email },
    process.env.JWT_SECRET,
    { expiresIn: "12h" }
  );
}

function sanitize(user) {
  const { passwordHash, ...rest } = user;
  return rest;
}

module.exports = router;
