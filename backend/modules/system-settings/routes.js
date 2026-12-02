const express = require("express")

const requireLogin = require("../../middleware/requireLogin")
const requireRole = require("../../middleware/requireRole")
const {
  detectProviderFromApiKey,
  getCurrentConfig,
  getDefaultBaseUrl,
  getProviderLabel,
  listModels,
  saveConfig,
  testConnection,
} = require("../ai/configService")
const SystemSettingService = require("./service")

const router = express.Router()

function toNumber(value) {
  if (value === "" || value === null || value === undefined) return NaN
  return Number(value)
}

function normalizeSchoolYear(value) {
  const input = String(value || "").trim().replace("–", "-")
  const match = input.match(/^(\d{4})-(\d{4})$/)
  if (!match) return null

  const startYear = Number(match[1])
  const endYear = Number(match[2])
  if (endYear !== startYear + 1) return null

  return `${startYear}-${endYear}`
}

function normalizeBooleanSetting(value) {
  if (value === true) return "1"
  if (value === false) return "0"

  const normalized = String(value || "").trim().toLowerCase()
  if (["1", "true", "yes", "co", "có"].includes(normalized)) return "1"
  if (["0", "false", "no", "khong", "không"].includes(normalized)) return "0"

  return null
}

router.get("/offline-duty", requireLogin, requireRole(["admin", "co_do"]), async (req, res) => {
  try {
    const value = await SystemSettingService.get("offline_duty_enabled", "1")
    res.json({ enabled: SystemSettingService.isEnabled(value, true) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || "Internal error" })
  }
})

function buildAdminAiErrorResponse(err, fallbackProvider = "custom") {
  const provider = String(err?.provider || fallbackProvider || "custom").trim().toLowerCase()
  const label = getProviderLabel(provider)

  return {
    success: false,
    provider,
    providerLabel: label,
    status: err?.aiStatus || err?.status || 500,
    message: err?.adminMessage || err?.publicMessage || err?.message || "AI unavailable",
    suggestion: err?.suggestion,
  }
}

function toAdminAiConfig(config) {
  const { apiKey, ...safeConfig } = config
  return {
    ...safeConfig,
    hasApiKey: Boolean(apiKey),
  }
}

function validateGeneralSettingsPayload(payload) {
  const settings = payload?.settings

  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    const error = new Error("Invalid settings payload")
    error.status = 400
    throw error
  }

  const normalized = {}

  if ("school_name" in settings) {
    const name = String(settings.school_name || "").trim()
    if (!name || name.length > 150) {
      const error = new Error("Tên trường phải có từ 1 đến 150 ký tự")
      error.status = 400
      throw error
    }
    normalized.school_name = name
  }
  if ("school_logo" in settings) {
    const logo = String(settings.school_logo || "").trim()
    if (logo && (!logo.startsWith("/assets/") || logo.startsWith("//") || logo.length > 500)) {
      const error = new Error("Logo phải là đường dẫn trong /assets/")
      error.status = 400
      throw error
    }
    normalized.school_logo = logo
  }

  if ("base_score" in settings) {
    const baseScore = toNumber(settings.base_score)
    if (!Number.isFinite(baseScore) || baseScore < 0) {
      const error = new Error("Điểm gốc mỗi lớp phải lớn hơn hoặc bằng 0")
      error.status = 400
      throw error
    }

    normalized.base_score = String(baseScore)
  }

  if ("school_year" in settings) {
    const schoolYear = normalizeSchoolYear(settings.school_year)
    if (!schoolYear) {
      const error = new Error("Năm học phải đúng định dạng yyyy-yyyy, ví dụ 2026-2027")
      error.status = 400
      throw error
    }

    normalized.school_year = schoolYear
  }

  if ("use_electronic_gradebook" in settings) {
    const enabled = normalizeBooleanSetting(settings.use_electronic_gradebook)
    if (enabled === null) {
      const error = new Error("Cau hinh so dau bai dien tu khong hop le")
      error.status = 400
      throw error
    }

    normalized.use_electronic_gradebook = enabled
  }

  for (const key of ["weekly_bonus_enabled", "weekly_bonus_require_all_entries"]) {
    if (!(key in settings)) continue
    const enabled = normalizeBooleanSetting(settings[key])
    if (enabled === null) {
      const error = new Error("Cau hinh thuong so dau bai khong hop le")
      error.status = 400
      throw error
    }
    normalized[key] = enabled
  }

  if ("offline_duty_enabled" in settings) {
    const enabled = normalizeBooleanSetting(settings.offline_duty_enabled)
    if (enabled === null) {
      const error = new Error("Cấu hình trực ngoại tuyến không hợp lệ")
      error.status = 400
      throw error
    }
    normalized.offline_duty_enabled = enabled
  }

  if ("limited_edit_categories" in settings) {
    let categories
    try {
      categories = Array.isArray(settings.limited_edit_categories)
        ? settings.limited_edit_categories
        : JSON.parse(String(settings.limited_edit_categories || ""))
    } catch {
      categories = null
    }
    categories = [...new Set((categories || []).map((item) => String(item || "").trim()).filter(Boolean))]
    if (!categories.length) {
      const error = new Error("Phải cấu hình ít nhất một category cho chỉnh sửa giới hạn")
      error.status = 400
      throw error
    }
    normalized.limited_edit_categories = JSON.stringify(categories)
  }

  if ("diary_schedule_binding_enabled" in settings) {
    const enabled = normalizeBooleanSetting(settings.diary_schedule_binding_enabled)
    if (enabled === null) {
      const error = new Error("Cấu hình bám thời khóa biểu không hợp lệ")
      error.status = 400
      throw error
    }
    normalized.diary_schedule_binding_enabled = enabled
  }

  for (const key of ["weekly_bonus_score_threshold", "weekly_bonus_points"]) {
    if (!(key in settings)) continue
    const value = toNumber(settings[key])
    if (!Number.isFinite(value) || value < 0) {
      const error = new Error("Gia tri thuong so dau bai phai la so khong am")
      error.status = 400
      throw error
    }
    normalized[key] = String(value)
  }

  if (Object.keys(normalized).length === 0) {
    const error = new Error("Không có cấu hình nào để cập nhật")
    error.status = 400
    throw error
  }

  return normalized
}

function normalizeAiPayload(payload = {}) {
  return {
    provider: String(payload.provider || "").trim().toLowerCase(),
    apiKey: String(payload.apiKey || "").trim(),
    baseUrl: String(payload.baseUrl || "").trim(),
    model: String(payload.model || "").trim(),
    temperature: payload.temperature,
  }
}

function validateAiTestPayload(payload) {
  const normalized = normalizeAiPayload(payload)

  if (!normalized.apiKey) {
    const error = new Error("API Key không được để trống")
    error.status = 400
    throw error
  }

  return normalized
}

function validateAiSavePayload(payload) {
  const normalized = normalizeAiPayload(payload)
  const temperature = toNumber(payload.temperature)

  if (!normalized.apiKey) {
    const error = new Error("API Key không được để trống")
    error.status = 400
    throw error
  }

  if (!normalized.model) {
    const error = new Error("Model không được để trống")
    error.status = 400
    throw error
  }

  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    const error = new Error("Temperature phải nằm trong khoảng 0 đến 2")
    error.status = 400
    throw error
  }

  return {
    ...normalized,
    temperature,
  }
}

router.get("/public", async (req, res) => {
  try {
    res.json({
      schoolName: await SystemSettingService.get("school_name", process.env.DEMO_MODE === "true" ? "Trường THPT Demo" : "Trường THPT Nguyễn Trãi - Bình Dương"),
      schoolLogo: await SystemSettingService.get("school_logo", "") || (process.env.DEMO_MODE === "true" ? "/demo-logo.svg" : "/logo.png"),
      demoMode: process.env.DEMO_MODE === "true",
      ...(process.env.DEMO_MODE === "true" ? { demoPin: process.env.DEMO_PUBLIC_PIN } : {}),
    })
  } catch (err) {
    res.status(500).json({ error: "Không thể tải thông tin trường." })
  }
})

router.get("/", requireLogin, requireRole(["admin"]), async (req, res) => {
  try {
    const settings = await SystemSettingService.getAdminSettingsView()
    res.json({ success: true, settings })
  } catch (err) {
    console.error(err)
    res.status(err.status || 500).json({ error: err.message || "Internal error" })
  }
})

router.put("/", requireLogin, requireRole(["admin"]), async (req, res) => {
  try {
    const updates = validateGeneralSettingsPayload(req.body)
    await SystemSettingService.update(updates, req.session.user?.username || "system")
    const settings = await SystemSettingService.getAdminSettingsView()
    res.json({ success: true, settings })
  } catch (err) {
    console.error(err)
    res.status(err.status || 500).json({ error: err.message || "Internal error" })
  }
})

router.get("/ai", requireLogin, requireRole(["admin"]), async (req, res) => {
  try {
    const config = await getCurrentConfig()
    res.json({ success: true, config: toAdminAiConfig(config) })
  } catch (err) {
    console.error(err)
    const payload = buildAdminAiErrorResponse(err)
    res.status(payload.status || 500).json(payload)
  }
})

router.get("/ai/models", requireLogin, requireRole(["admin"]), async (req, res) => {
  try {
    const payload = normalizeAiPayload(req.query)
    const result = await listModels(payload)

    res.json({
      success: true,
      provider: result.provider,
      providerLabel: result.providerLabel,
      baseUrl: result.baseUrl,
      models: result.models,
    })
  } catch (err) {
    console.error(err)
    const payload = buildAdminAiErrorResponse(err, req.query?.provider)
    res.status(payload.status || 500).json(payload)
  }
})

router.post("/ai/test-connection", requireLogin, requireRole(["admin"]), async (req, res) => {
  try {
    const payload = validateAiTestPayload(req.body)
    const result = await testConnection(payload)

    res.json({
      success: true,
      provider: result.provider,
      providerLabel: result.providerLabel,
      detectedProvider: result.detectedProvider || detectProviderFromApiKey(payload.apiKey),
      baseUrl: result.baseUrl || getDefaultBaseUrl(result.provider),
      model: result.model || "",
      models: result.models || [],
      message: result.message || "Kết nối AI thành công.",
    })
  } catch (err) {
    console.error(err)
    const payload = buildAdminAiErrorResponse(err, req.body?.provider || detectProviderFromApiKey(req.body?.apiKey))
    res.status(payload.status || 500).json(payload)
  }
})

router.put("/ai", requireLogin, requireRole(["admin"]), async (req, res) => {
  try {
    const payload = validateAiSavePayload(req.body)
    const config = await saveConfig(payload, req.session.user?.username || "system")

    res.json({
      success: true,
      config: toAdminAiConfig({
        ...config,
        providerLabel: getProviderLabel(config.provider),
      }),
      message: "Đã lưu cấu hình AI.",
    })
  } catch (err) {
    console.error(err)
    const payload = buildAdminAiErrorResponse(err, req.body?.provider || detectProviderFromApiKey(req.body?.apiKey))
    res.status(payload.status || 500).json(payload)
  }
})

module.exports = router
