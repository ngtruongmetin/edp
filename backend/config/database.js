const { Pool } = require("pg")
const { loadEnv } = require("./env")
const {
  currentGenerationEnvelope,
  currentRequestUsesServerGeneration,
  withCurrentSchoolYearGenerationFence,
  withSchoolYearGenerationFence,
} = require("../utils/schoolYearGenerationFence")

loadEnv()

const dbTimezone = process.env.DB_TIMEZONE || "Asia/Ho_Chi_Minh"

function createPoolConfig() {
  if (process.env.DATABASE_URL) {
    return {
      connectionString: process.env.DATABASE_URL,
      options: `-c timezone=${dbTimezone}`,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    }
  }

  return {
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME || "edp",
    user: process.env.DB_USER || "postgres",
    password: process.env.DB_PASSWORD || "",
    options: `-c timezone=${dbTimezone}`,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  }
}

const pool = new Pool(createPoolConfig())
const originalPoolQuery = pool.query.bind(pool)

pool.query = function fencedPoolQuery(query, values, callback) {
  const args = typeof values === "function" ? [] : (values === undefined ? [] : [values])
  const done = typeof values === "function" ? values : callback
  const envelope = currentGenerationEnvelope()
  const sql = typeof query === "string" ? query : query?.text
  if (!envelope || !/^\s*(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(String(sql || ""))) {
    return done ? originalPoolQuery(query, ...args, done) : originalPoolQuery(query, ...args)
  }

  const result = currentRequestUsesServerGeneration()
    ? withCurrentSchoolYearGenerationFence(pool, (client) => client.query(query, ...args))
    : withSchoolYearGenerationFence(pool, {
      school_year_id: envelope.school_year_id,
      generation: envelope.generation,
    }, (client) => client.query(query, ...args)).then((wrapped) => wrapped.response)
  if (done) {
    result.then((value) => done(null, value), (error) => done(error))
    return undefined
  }
  return result
}

pool.on("error", (err) => {
  console.error("[database] unexpected pool error:", err.message)
})

module.exports = {
  pool,
}
