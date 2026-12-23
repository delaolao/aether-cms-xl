/**
 * PDF 在线阅读器 API
 *
 *   POST /api/pdf/upload      后台上传受保护 PDF（需登录）
 *   GET  /api/pdf/file        后台读取受保护 PDF（封面生成用，需登录）
 *   GET  /api/pdf/stream?t=…  前台阅读器取流（短期加密凭证，无需登录）
 *
 * 受保护文件放在 content/uploads/vault/ 下，静态文件守卫已禁止直接访问；
 * 前台 HTML 里不出现 PDF 路径或下载链接。
 */

import { readFile } from "node:fs/promises"
import { resolveVaultPdf, saveVaultPdf, verifyPdfViewerToken } from "../lib/media/pdf-vault.js"

const PDF_HEADERS = {
    "Content-Type": "application/pdf",
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store, max-age=0",
    Pragma: "no-cache",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "Referrer-Policy": "no-referrer",
}

/** 读取并返回一个受保护 PDF；失败时返回 false（已写响应） */
async function respondWithPdf(res, resolved) {
    try {
        const buffer = await readFile(resolved.absPath)
        res.statusCode = 200
        for (const [name, value] of Object.entries(PDF_HEADERS)) res.setHeader(name, value)
        res.setHeader("Content-Length", String(buffer.length))
        return res.end(buffer)
    } catch (error) {
        console.error("[pdf] read failed:", error.message)
        res.status(500).json({ success: false, error: "Failed to read PDF" })
        return false
    }
}

export function setupPdfApi(app, systems) {
    const { authenticate, paths } = systems
    const uploadsDir = paths?.uploadsDir || "content/uploads"

    // 后台上传受保护 PDF（multipart 字段名 file，与 /api/media/upload 一致）
    app.post(
        "/api/pdf/upload",
        authenticate,
        async (req, res) => {
            try {
                const fileData = req.body && req.body.file && req.body.file[0]
                if (!fileData || !fileData.body) {
                    return res.status(400).json({ success: false, error: "No file uploaded" })
                }
                const buffer = Buffer.isBuffer(fileData.body) ? fileData.body : Buffer.from(fileData.body)
                const saved = saveVaultPdf(buffer, fileData.filename, { uploadsDir })
                return res.status(201).json({ success: true, data: saved })
            } catch (error) {
                console.error("[pdf] upload failed:", error.message)
                return res.status(400).json({ success: false, error: error.message })
            }
        },
        10
    )

    // 后台（封面生成）读取受保护 PDF：必须已登录
    app.get("/api/pdf/file", authenticate, async (req, res) => {
        const path = req.queryParams?.get("path") || ""
        const resolved = resolveVaultPdf(path, { uploadsDir })
        if (!resolved) return res.status(404).json({ success: false, error: "PDF not found" })
        return respondWithPdf(res, resolved)
    })

    // 前台阅读器取流：只认短期加密凭证
    app.get("/api/pdf/stream", async (req, res) => {
        const token = req.queryParams?.get("t") || ""
        const verified = verifyPdfViewerToken(token)
        if (!verified) {
            return res.status(403).json({ success: false, error: "Invalid or expired token" })
        }
        const resolved = resolveVaultPdf(verified.relPath, { uploadsDir })
        if (!resolved) return res.status(404).json({ success: false, error: "PDF not found" })
        return respondWithPdf(res, resolved)
    })
}
