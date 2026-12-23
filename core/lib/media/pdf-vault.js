/**
 * PDF 在线阅读器 —— 受保护存储、签名访问与阅读器 HTML
 *
 * 新的 PDF 发布方式（与现有 [file:…] 附件下载并行）：
 *
 *   正文写 [pdfviewer:vault/documents/xxx.pdf|显示名]
 *   - PDF 存在 content/uploads/vault/documents/（静态文件守卫禁止直接访问）
 *   - 渲染时只输出阅读器容器 + 一个 AES-GCM 加密的短期查看凭证，不输出文件路径/URL
 *   - 前端 pdf.js 通过 /api/pdf/stream?t=… 取流并渲染到 canvas
 *
 * 现有 [file:…] 附件模式完全不受影响。
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import { extname, join, resolve, sep } from "node:path"
import { normalizeFilename } from "../store/utils/path-utils.js"
import { formatBytes } from "./attachments.js"

export const VAULT_DIRNAME = "vault"
export const VAULT_DOCUMENTS = `${VAULT_DIRNAME}/documents`

const DEFAULT_UPLOADS_DIR = "content/uploads"
const DEV_SECRET = "insecure-dev-secret-change-me"
/** 查看凭证有效期（秒）；可用 PDF_VIEWER_TOKEN_TTL 覆盖 */
const DEFAULT_TOKEN_TTL = 12 * 60 * 60

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
}

function tokenKey() {
    // 与 COOKIE_SECRET 同源：不新增配置项；未设置时退回与 app.js 一致的开发值
    return createHash("sha256").update(process.env.COOKIE_SECRET || DEV_SECRET).digest()
}

function tokenTtlSeconds() {
    const value = Number(process.env.PDF_VIEWER_TOKEN_TTL || DEFAULT_TOKEN_TTL)
    return Number.isFinite(value) && value >= 60 ? Math.floor(value) : DEFAULT_TOKEN_TTL
}

/**
 * 规范化并校验 directive 里的 vault 相对路径。
 * 只接受 `vault/…​.pdf`，拒绝目录穿越与外链。
 * @param {string} input
 * @returns {string} 合法路径；非法返回空串
 */
export function normalizeVaultRelativePath(input) {
    if (typeof input !== "string") return ""
    let path = input.trim().split(/[?#]/)[0].replace(/\\/g, "/").replace(/^\/+/, "")
    path = path.replace(/\/{2,}/g, "/")
    if (!path || !/^vault\//i.test(path)) return ""
    if (!/\.pdf$/i.test(path)) return ""
    if (/(^|\/)\.\.(\/|$)/.test(path)) return ""
    return path
}

/**
 * 把 vault 相对路径解析成磁盘上的真实文件。
 * @param {string} relPath
 * @param {{uploadsDir?: string}} [options]
 * @returns {{absPath: string, relPath: string, size: number}|null}
 */
export function resolveVaultPdf(relPath, options = {}) {
    const uploadsDir = options.uploadsDir || DEFAULT_UPLOADS_DIR
    const rel = normalizeVaultRelativePath(relPath)
    if (!rel) return null

    const vaultRoot = resolve(uploadsDir, VAULT_DIRNAME)
    const absPath = resolve(uploadsDir, rel)
    if (absPath !== vaultRoot && !absPath.startsWith(vaultRoot + sep)) return null
    if (!existsSync(absPath)) return null

    try {
        const stats = statSync(absPath)
        if (!stats.isFile()) return null
        return { absPath, relPath: rel, size: stats.size }
    } catch {
        return null
    }
}

/**
 * 保存一份受保护的 PDF（仅接受真正的 PDF 字节）。
 * @param {Buffer} buffer
 * @param {string} originalFilename
 * @param {{uploadsDir?: string}} [options]
 */
export function saveVaultPdf(buffer, originalFilename, options = {}) {
    const uploadsDir = options.uploadsDir || DEFAULT_UPLOADS_DIR
    if (!Buffer.isBuffer(buffer) || buffer.length < 5 || buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
        throw new Error("不是有效的 PDF 文件")
    }

    const original = String(originalFilename || "document.pdf")
        .replace(/\\/g, "/")
        .split("/")
        .pop()
    if (extname(original).toLowerCase() !== ".pdf") {
        throw new Error("仅支持 PDF 文件")
    }

    const base = normalizeFilename(original).replace(/\.pdf$/i, "") || "document"
    const filename = `${base}-${randomBytes(8).toString("hex")}.pdf`
    const dir = join(uploadsDir, VAULT_DIRNAME, "documents")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, filename), buffer)

    return {
        path: `${VAULT_DOCUMENTS}/${filename}`,
        filename,
        originalFilename: original,
        size: buffer.length,
        type: "pdf",
    }
}

/**
 * 生成短期查看凭证：AES-256-GCM 加密 `{p,e}`。
 * 凭证里不暴露明文路径，也无法伪造；过期后接口返回 403。
 * @param {string} relPath
 * @param {number} [ttl]
 * @returns {string}
 */
export function createPdfViewerToken(relPath, ttl) {
    const rel = normalizeVaultRelativePath(relPath)
    if (!rel) throw new Error("Invalid vault path")

    const expires = Date.now() + Number(ttl || tokenTtlSeconds()) * 1000
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv)
    const plain = Buffer.from(JSON.stringify({ p: rel, e: expires }), "utf8")
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([iv, tag, ciphertext]).toString("base64url")
}

/**
 * 校验并解出查看凭证。
 * @param {string} token
 * @returns {{relPath: string, exp: number}|null}
 */
export function verifyPdfViewerToken(token) {
    try {
        const raw = Buffer.from(String(token || ""), "base64url")
        if (raw.length < 12 + 16 + 2) return null

        const iv = raw.subarray(0, 12)
        const tag = raw.subarray(12, 28)
        const ciphertext = raw.subarray(28)
        const decipher = createDecipheriv("aes-256-gcm", tokenKey(), iv)
        decipher.setAuthTag(tag)
        const data = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"))

        if (!data || typeof data.p !== "string" || typeof data.e !== "number") return null
        if (Date.now() > data.e) return null
        const relPath = normalizeVaultRelativePath(data.p)
        if (!relPath) return null
        return { relPath, exp: data.e }
    } catch {
        return null
    }
}

/**
 * 生成 [pdfviewer:…] 指令对应的阅读器 HTML。
 * @param {{path: string, name?: string, uploadsDir?: string}} options
 * @returns {string}
 */
export function buildPdfViewerHtml({ path, name, uploadsDir } = {}) {
    const resolved = resolveVaultPdf(path, { uploadsDir })
    const title = String(name || "").trim() || String(path || "").split("/").pop() || "PDF"

    if (!resolved) {
        return `<div class="pdf-viewer pdf-viewer-error" role="alert">PDF 阅读器：文件不存在或尚未上传。</div>`
    }

    let token = ""
    try {
        token = createPdfViewerToken(resolved.relPath)
    } catch {
        return `<div class="pdf-viewer pdf-viewer-error" role="alert">PDF 阅读器：无法生成阅读凭证。</div>`
    }

    return `<figure class="pdf-viewer" data-pdf-viewer data-pdf-token="${escapeHtml(token)}" data-pdf-title="${escapeHtml(
        title
    )}">
  <div class="pdf-viewer__toolbar" data-pdf-toolbar></div>
  <div class="pdf-viewer__stage" data-pdf-stage tabindex="0" aria-label="PDF 阅读器">
    <canvas class="pdf-viewer__canvas" data-pdf-canvas></canvas>
    <div class="pdf-viewer__status" data-pdf-status role="status" aria-live="polite">正在加载 PDF…</div>
  </div>
  <figcaption class="pdf-viewer__caption">
    <span class="pdf-viewer__title">📖 ${escapeHtml(title)}</span>${
        resolved.size ? `<span class="pdf-viewer__meta">${escapeHtml(formatBytes(resolved.size))}</span>` : ""
    }
    <span class="pdf-viewer__hint">在线阅览</span>
  </figcaption>
  <noscript><div class="pdf-viewer__noscript">请启用 JavaScript 后使用在线阅读器。</div></noscript>
</figure>`
}
