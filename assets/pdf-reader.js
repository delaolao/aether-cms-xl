/**
 * PDF 在线阅读器（前台）
 *
 * 由 core/lib/media/pdf-vault.js 生成的 [data-pdf-viewer] 容器驱动：
 *   - 通过短期凭证向 /api/pdf/stream 取流（页面里没有 PDF 文件直链）
 *   - pdf.js 渲染到 canvas，提供翻页 / 缩放 / 全屏
 *   - 不提供下载、打印入口；打印样式在 aether-extras.css 中隐藏阅读器
 */

(function () {
    "use strict"

    // 复用后台已随仓库提供的 pdf.js，避免再复制一份 1.8MB 的产物
    const PDFJS_ROOT = "/core/admin/static/vendors/pdfjs"
    let pdfjsPromise = null

    function loadPdfjs() {
        if (pdfjsPromise) return pdfjsPromise
        pdfjsPromise = import(/* @vite-ignore */ `${PDFJS_ROOT}/pdf.min.mjs`).then((mod) => {
            const pdfjs = mod.default && mod.default.getDocument ? mod.default : mod
            if (pdfjs.GlobalWorkerOptions) {
                pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS_ROOT}/pdf.worker.min.mjs`
            }
            return pdfjs
        })
        return pdfjsPromise
    }

    function buildToolbar(toolbar) {
        toolbar.innerHTML = `
            <button type="button" data-pdf-prev title="上一页" aria-label="上一页">‹</button>
            <span class="pdf-viewer__pager">
                <input data-pdf-page type="number" min="1" value="1" inputmode="numeric" aria-label="页码" />
                / <span data-pdf-count>–</span>
            </span>
            <button type="button" data-pdf-next title="下一页" aria-label="下一页">›</button>
            <span class="pdf-viewer__spacer"></span>
            <button type="button" data-pdf-zoom-out title="缩小" aria-label="缩小">－</button>
            <span class="pdf-viewer__zoom" data-pdf-zoom>100%</span>
            <button type="button" data-pdf-zoom-in title="放大" aria-label="放大">＋</button>
            <button type="button" data-pdf-fit title="适应宽度">适应宽度</button>
            <button type="button" data-pdf-fullscreen title="全屏" aria-label="全屏">全屏</button>`
    }

    function initViewer(root) {
        if (!root || root.dataset.pdfReady === "1") return
        root.dataset.pdfReady = "1"

        const token = root.dataset.pdfToken || ""
        delete root.dataset.pdfToken

        const toolbar = root.querySelector("[data-pdf-toolbar]")
        const stage = root.querySelector("[data-pdf-stage]")
        const canvas = root.querySelector("[data-pdf-canvas]")
        const status = root.querySelector("[data-pdf-status]")
        if (!toolbar || !stage || !canvas || !status) return

        buildToolbar(toolbar)
        const el = {
            prev: toolbar.querySelector("[data-pdf-prev]"),
            next: toolbar.querySelector("[data-pdf-next]"),
            page: toolbar.querySelector("[data-pdf-page]"),
            count: toolbar.querySelector("[data-pdf-count]"),
            zoomOut: toolbar.querySelector("[data-pdf-zoom-out]"),
            zoomIn: toolbar.querySelector("[data-pdf-zoom-in]"),
            zoom: toolbar.querySelector("[data-pdf-zoom]"),
            fit: toolbar.querySelector("[data-pdf-fit]"),
            fullscreen: toolbar.querySelector("[data-pdf-fullscreen]"),
            stage,
            canvas,
            status,
        }

        const state = {
            pdf: null,
            pageNum: 1,
            pageCount: 0,
            zoom: 1,
            renderTask: null,
            renderSeq: 0,
            loading: false,
        }

        // 阅读器内禁用右键菜单（不依赖它做安全边界，只减少误操作）
        root.addEventListener("contextmenu", (event) => event.preventDefault())
        root.addEventListener("dragstart", (event) => event.preventDefault())

        const setStatus = (message) => {
            if (message) {
                el.status.textContent = message
                el.status.hidden = false
            } else {
                el.status.hidden = true
            }
        }

        const updateUi = () => {
            el.page.value = String(state.pageNum)
            el.page.max = String(state.pageCount || 1)
            el.page.disabled = !state.pageCount
            el.count.textContent = state.pageCount ? String(state.pageCount) : "–"
            el.zoom.textContent = `${Math.round(state.zoom * 100)}%`
            el.prev.disabled = !state.pageCount || state.pageNum <= 1
            el.next.disabled = !state.pageCount || state.pageNum >= state.pageCount
            el.zoomOut.disabled = !state.pdf || state.zoom <= 0.5
            el.zoomIn.disabled = !state.pdf || state.zoom >= 4
            el.fit.disabled = !state.pdf
            el.fullscreen.disabled = !state.pdf
        }

        async function renderCurrentPage() {
            if (!state.pdf) return
            const seq = ++state.renderSeq
            if (state.renderTask) {
                try {
                    state.renderTask.cancel()
                } catch {
                    /* ignore */
                }
                state.renderTask = null
            }

            try {
                const page = await state.pdf.getPage(state.pageNum)
                if (seq !== state.renderSeq) return

                const baseViewport = page.getViewport({ scale: 1 })
                const available = Math.max(220, el.stage.clientWidth - 24)
                const fitScale = available / baseViewport.width
                const cssScale = fitScale * state.zoom
                const dpr = Math.min(window.devicePixelRatio || 1, 2)
                const viewport = page.getViewport({ scale: cssScale * dpr })

                el.canvas.width = Math.max(1, Math.floor(viewport.width))
                el.canvas.height = Math.max(1, Math.floor(viewport.height))
                el.canvas.style.width = `${Math.floor(viewport.width / dpr)}px`
                el.canvas.style.height = `${Math.floor(viewport.height / dpr)}px`

                const context = el.canvas.getContext("2d", { alpha: false })
                // pdf.js 页面透明底 → 先铺白底
                context.save()
                context.fillStyle = "#ffffff"
                context.fillRect(0, 0, el.canvas.width, el.canvas.height)
                context.restore()

                const task = page.render({ canvasContext: context, viewport })
                state.renderTask = task
                await task.promise
                if (seq !== state.renderSeq) return
                state.renderTask = null
                setStatus("")
                updateUi()
            } catch (error) {
                // 翻页时取消上一次渲染属于正常流程
                if (error && (error.name === "RenderingCancelledException" || /cancel/i.test(String(error.message || "")))) {
                    return
                }
                console.error("[pdf-reader] render failed:", error)
                setStatus("PDF 渲染失败，请刷新页面后重试")
            }
        }

        const goTo = (page) => {
            if (!state.pdf) return
            const next = Math.min(state.pageCount, Math.max(1, Number(page) || 1))
            if (next === state.pageNum) {
                updateUi()
                return
            }
            state.pageNum = next
            updateUi()
            renderCurrentPage()
        }

        const setZoom = (value) => {
            if (!state.pdf) return
            state.zoom = Math.min(4, Math.max(0.5, value))
            updateUi()
            renderCurrentPage()
        }

        el.prev.addEventListener("click", () => goTo(state.pageNum - 1))
        el.next.addEventListener("click", () => goTo(state.pageNum + 1))
        el.page.addEventListener("change", () => goTo(el.page.value))
        el.page.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault()
                goTo(el.page.value)
            }
        })
        el.zoomOut.addEventListener("click", () => setZoom(state.zoom / 1.2))
        el.zoomIn.addEventListener("click", () => setZoom(state.zoom * 1.2))
        el.fit.addEventListener("click", () => {
            state.zoom = 1
            updateUi()
            renderCurrentPage()
        })
        el.fullscreen.addEventListener("click", () => {
            if (document.fullscreenElement === root) {
                document.exitFullscreen?.()
            } else {
                root.requestFullscreen?.()
            }
        })
        document.addEventListener("fullscreenchange", () => {
            el.fullscreen.textContent = document.fullscreenElement === root ? "退出全屏" : "全屏"
            if (state.pdf) setTimeout(renderCurrentPage, 80)
        })
        root.addEventListener("keydown", (event) => {
            if (event.target && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return
            if (event.key === "ArrowLeft" || event.key === "PageUp") {
                event.preventDefault()
                goTo(state.pageNum - 1)
            } else if (event.key === "ArrowRight" || event.key === "PageDown") {
                event.preventDefault()
                goTo(state.pageNum + 1)
            }
        })

        let resizeTimer = null
        const onResize = () => {
            if (!state.pdf) return
            clearTimeout(resizeTimer)
            resizeTimer = setTimeout(renderCurrentPage, 160)
        }
        if (typeof ResizeObserver === "function") {
            new ResizeObserver(onResize).observe(el.stage)
        } else {
            window.addEventListener("resize", onResize)
        }

        async function start() {
            if (state.loading) return
            state.loading = true
            setStatus("正在加载 PDF…")
            updateUi()
            try {
                if (!token) throw new Error("missing token")
                const response = await fetch(`/api/pdf/stream?t=${encodeURIComponent(token)}`, {
                    credentials: "omit",
                    cache: "no-store",
                })
                if (!response.ok) {
                    const err = new Error(`HTTP ${response.status}`)
                    err.status = response.status
                    throw err
                }
                const data = new Uint8Array(await response.arrayBuffer())
                const pdfjs = await loadPdfjs()
                state.pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise
                state.pageCount = state.pdf.numPages
                state.pageNum = 1
                updateUi()
                await renderCurrentPage()
            } catch (error) {
                console.error("[pdf-reader] load failed:", error)
                if (error && error.status === 403) {
                    setStatus("阅读凭证已过期，请刷新页面后重试")
                } else {
                    setStatus("PDF 加载失败，请刷新页面后重试")
                }
                updateUi()
            } finally {
                state.loading = false
            }
        }

        updateUi()
        start()
    }

    const boot = () => {
        document.querySelectorAll("[data-pdf-viewer]").forEach(initViewer)
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot)
    } else {
        boot()
    }
})()
