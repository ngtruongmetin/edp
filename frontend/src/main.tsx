import React from "react"
import ReactDOM from "react-dom/client"
import { registerSW } from "virtual:pwa-register"
import "./index.css"

let refreshForNewServiceWorker = false

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshForNewServiceWorker) return
    refreshForNewServiceWorker = true
    window.location.reload()
  })
}

const updateSW = registerSW({
  immediate: true,
  onNeedRefresh() {
    void updateSW?.(true)
  },
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return

    const checkForUpdate = () => {
      void registration.update()
    }

    checkForUpdate()
    window.setInterval(checkForUpdate, 60 * 60 * 1000)
  },
})

function isZaloWebView() {
  const ua = String(navigator.userAgent || "").toLowerCase()
  return ua.includes("zalo")
}

function isAndroid() {
  const ua = String(navigator.userAgent || "").toLowerCase()
  return ua.includes("android")
}

function tryOpenInChromeAndroid(url: string) {
  // Best-effort: use Android intent to open in Chrome.
  // If Chrome isn't available, Android should fall back via browser_fallback_url.
  const clean = url.replace(/^https?:\/\//i, "")
  const scheme = url.startsWith("https://") ? "https" : "http"
  const intent =
    `intent://${clean}` +
    `#Intent;scheme=${scheme};package=com.android.chrome;` +
    `S.browser_fallback_url=${encodeURIComponent(url)};end`
  window.location.href = intent
}

;(function guardZaloWebView() {
  if (!isZaloWebView()) return

  const url = window.location.href
  const attemptedKey = "edp_zalo_open_attempted"
  const attempted = sessionStorage.getItem(attemptedKey) === "1"

  // Try once per session to avoid redirect loops.
  if (!attempted && isAndroid()) {
    sessionStorage.setItem(attemptedKey, "1")
    tryOpenInChromeAndroid(url)
  }

  // If still in Zalo WebView, show guidance page.
  window.setTimeout(() => {
    if (!isZaloWebView()) return
    const u = encodeURIComponent(url)
    const target = `/open-in-browser?u=${u}`
    if (window.location.pathname !== "/open-in-browser") {
      window.location.replace(target)
    }
  }, 700)
})()

async function startApplication() {
  const root = document.getElementById("root")
  if (!root) return

  try {
    const { initializeDutyCore } = await import("./dutyCore")
    await initializeDutyCore()
    const [{ default: App }, { AuthProvider }] = await Promise.all([
      import("./App"),
      import("./auth/AuthContext"),
    ])
    ReactDOM.createRoot(root).render(
      <React.StrictMode>
        <AuthProvider>
          <App />
        </AuthProvider>
      </React.StrictMode>,
    )
  } catch (error) {
    console.error("Application startup failed", error)
    root.className = "flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center text-gray-700"
    const message = document.createElement("p")
    message.setAttribute("role", "alert")
    message.textContent = "Không thể khởi động ứng dụng. Hãy thử lại."
    const retryButton = document.createElement("button")
    retryButton.type = "button"
    retryButton.className = "rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
    retryButton.textContent = "Thử lại"
    retryButton.addEventListener("click", () => window.location.reload(), { once: true })
    root.replaceChildren(message, retryButton)
  }
}

void startApplication()
