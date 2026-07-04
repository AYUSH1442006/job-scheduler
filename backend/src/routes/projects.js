const express = require("express");
const { z } = require("zod");
const prisma = require("../db");
const { validate } = require("../middleware/validate");
const { ApiError } = require("../middleware/errorHandler");

const router = express.Router();

router.get("/", async (req, res, next) => {
  try {
    const projects = await prisma.project.findMany({
      where: { orgId: req.user.orgId },
      orderBy: { createdAt: "desc" },
    });
    res.json({ data: projects });
  } catch (err) {
    next(err);
  }
});

const createSchema = z.object({ name: z.string().min(1) });

router.post("/", validate(createSchema), async (req, res, next) => {
  try {
    const project = await prisma.project.create({
      data: { name: req.body.name, orgId: req.user.orgId },
    });
    res.status(201).json({ data: project });
  } catch (err) {
    if (err.code === "P2002") return next(new ApiError(409, "Project name already exists", "DUPLICATE"));
    next(err);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, orgId: req.user.orgId },
      include: { queues: true },
    });
    if (!project) throw new ApiError(404, "Project not found", "NOT_FOUND");
    res.json({ data: project });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
