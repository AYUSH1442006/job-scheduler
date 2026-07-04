const express = require("express");
const prisma = require("../db");
const { parsePagination, paginatedResponse } = require("../lib/pagination");

const router = express.Router();

router.get("/", async (req, res, next) => {
  try {
    const { page, pageSize, skip, take } = parsePagination(req.query);
    const where = {
      resolved: false,
      job: { queue: { project: { orgId: req.user.orgId } } },
    };
    const [items, total] = await Promise.all([
      prisma.deadLetterEntry.findMany({
        where,
        include: { job: { select: { id: true, type: true, queueId: true, attemptCount: true } } },
        orderBy: { movedAt: "desc" },
        skip,
        take,
      }),
      prisma.deadLetterEntry.count({ where }),
    ]);
    res.json(paginatedResponse(items, total, page, pageSize));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
