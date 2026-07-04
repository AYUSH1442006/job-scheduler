// Integration test — requires DATABASE_URL to point at a real (test) Postgres
// instance with migrations applied. See README "Running tests".
const request = require("supertest");
const prisma = require("../src/db");
const app = require("../src/index");

const testEmail = `intern_${Date.now()}@example.com`;

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: testEmail } });
  await prisma.$disconnect();
});

describe("Auth flow", () => {
  let token;

  test("registers a new org + admin user", async () => {
    const res = await request(app).post("/api/auth/register").send({
      orgName: "Test Org",
      name: "Test Admin",
      email: testEmail,
      password: "password123",
    });
    expect(res.status).toBe(201);
    expect(res.body.token).toBeDefined();
    expect(res.body.user.email).toBe(testEmail);
    token = res.body.token;
  });

  test("rejects duplicate registration", async () => {
    const res = await request(app).post("/api/auth/register").send({
      orgName: "Test Org 2",
      name: "Dup",
      email: testEmail,
      password: "password123",
    });
    expect(res.status).toBe(409);
  });

  test("logs in with correct credentials", async () => {
    const res = await request(app).post("/api/auth/login").send({
      email: testEmail,
      password: "password123",
    });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });

  test("rejects bad password", async () => {
    const res = await request(app).post("/api/auth/login").send({
      email: testEmail,
      password: "wrongpassword",
    });
    expect(res.status).toBe(401);
  });

  test("rejects unauthenticated access to protected routes", async () => {
    const res = await request(app).get("/api/projects");
    expect(res.status).toBe(401);
  });

  test("allows authenticated access", async () => {
    const res = await request(app).get("/api/projects").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});
