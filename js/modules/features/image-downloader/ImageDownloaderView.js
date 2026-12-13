(function() {
    'use strict';

    const translate = (key, placeholders, fallback) => {
        return window.I18nService?.t(key, placeholders, fallback) || fallback;
    };

    class ImageDownloaderView {
        constructor(options = {}) {
            this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({});
            this.onDownload = typeof options.onDownload === 'function' ? options.onDownload : () => {};
            this.onImageDetached = typeof options.onImageDetached === 'function' ? options.onImageDetached : () => {};
            this.safeQuerySelectorAll = options.safeQuerySelectorAll || null;
            this.entries = new Map();
            this.rafId = 0;
            this.bodyObserver = null;
            this.listenersAttached = false;
            this.handleViewportChange = () => this.scheduleSync();
            this.handleBodyMutation = (mutations) => this.handleMutations(mutations);
        }

        hasDownloadButton(img) {
            return this.entries.has(img);
        }

        addDownloadButton(img) {
            if (!img || this.entries.has(img)) return;

            const overlay = this.createOverlay();
            const button = this.createDownloadButton(img);
            overlay.appendChild(button);
            this.entries.set(img, { overlay, button });

            this.syncEntry(img, this.entries.get(img));
            this.setupImageEvents(img, overlay, button);
            this.ensureGlobalObservers();
        }

        createOverlay() {
            const overlay = document.createElement('div');
            overlay.className = 'nws-image-overlay';
            overlay.dataset.nwsOverlay = 'true';

            // fixed 定位 + 视口坐标：不参与文档可滚动溢出，避免裁剪容器内图片
            // 的遮罩把横向 scrollWidth 撑出视口（x.com 侧栏卡片等场景）。
            // position 用 setProperty 带 important 覆盖 css/image-downloader.css 的
            // `position: absolute !important`（CSS !important 优先级高于无 !important 内联样式）。
            overlay.style.setProperty('position', 'fixed', 'important');
            overlay.style.pointerEvents = 'none';
            overlay.style.zIndex = '999999';

            document.body.appendChild(overlay);

            return overlay;
        }

        /**
         * 同步单个图片的遮罩位置与显隐。
         * 图片已被宿主页面移除（SPA 虚拟列表回收节点）时直接销毁遮罩，
         * 这是"下载按钮残留在文字上"的根因修复点。
         */
        syncEntry(img, entry) {
            if (!entry) return;

            if (!img.isConnected) {
                // 通知模块撤销"已处理"标记：宿主页面可能随后把同一个 img 节点重新插回 DOM
                this.onImageDetached(img);
                this.removeDownloadButton(img);
                return;
            }

            const rect = img.getBoundingClientRect();
            if (!rect.width || !rect.height) {
                entry.overlay.style.display = 'none';
                this.hideButton(entry.button);
                return;
            }

            entry.overlay.style.display = '';
            entry.overlay.style.setProperty('position', 'fixed', 'important');
            entry.overlay.style.left = `${rect.left}px`;
            entry.overlay.style.top = `${rect.top}px`;
            entry.overlay.style.width = `${rect.width}px`;
            entry.overlay.style.height = `${rect.height}px`;
            entry.overlay.style.pointerEvents = 'none';
            entry.overlay.style.zIndex = '999999';

            // 鼠标已不在图片/按钮上时回收 nws-visible，避免滚动或节点复用后残留可见按钮
            if (entry.button.classList.contains('nws-visible') && !this.isHovered(img, entry.button)) {
                this.hideButton(entry.button);
            }
        }

        isHovered(img, button) {
            try {
                return img.matches(':hover') || button.matches(':hover');
            } catch (error) {
                return false;
            }
        }

        createDownloadButton(img) {
            const config = this.getConfig();
            const button = document.createElement('button');
            button.className = `nws-download-button nws-download-button-${config.buttonPosition}`;
            button.innerHTML = `
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v4"></path>
                    <polyline points="7 10 12 15 17 10"></polyline>
                    <line x1="12" y1="15" x2="12" y2="3"></line>
                </svg>
            `;
            button.title = translate('download_image_button', null, '下载图片');
            button.style.pointerEvents = 'auto';

            button.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.onDownload(img);
            };

            return button;
        }

        showButton(button) {
            if (button) button.classList.add('nws-visible');
        }

        hideButton(button) {
            if (button) button.classList.remove('nws-visible');
        }

        setupImageEvents(img, overlay, button) {
            const showButton = () => this.showButton(button);
            const hideButton = () => this.hideButton(button);
            const keepVisible = (relatedTarget) => {
                if (!relatedTarget) return false;
                return relatedTarget === img ||
                    relatedTarget === button ||
                    (relatedTarget !== overlay && overlay.contains(relatedTarget));
            };

            // 遮罩整体 pointer-events:none，仅按钮可交互：不会吞掉宿主页面的点击，
            // 也不会因遮罩停留在旧坐标而被 :hover 误触发。
            img.addEventListener('mouseenter', showButton);
            img.addEventListener('mouseleave', (e) => {
                if (keepVisible(e.relatedTarget)) return;
                hideButton();
            });
            button.addEventListener('mouseenter', showButton);
            button.addEventListener('mouseleave', (e) => {
                if (keepVisible(e.relatedTarget)) return;
                hideButton();
            });

            img.addEventListener('error', () => {
                this.removeDownloadButton(img);
            });

            img.addEventListener('load', () => {
                this.syncEntry(img, this.entries.get(img));
            });
        }

        ensureGlobalObservers() {
            if (!this.listenersAttached) {
                window.addEventListener('scroll', this.handleViewportChange, { passive: true, capture: true });
                window.addEventListener('resize', this.handleViewportChange, { passive: true });
                this.listenersAttached = true;
            }

            if (!this.bodyObserver && typeof MutationObserver !== 'undefined' && document.body) {
                this.bodyObserver = new MutationObserver(this.handleBodyMutation);
                this.bodyObserver.observe(document.body, { childList: true, subtree: true });
            }
        }

        teardownGlobalObservers() {
            if (this.listenersAttached) {
                window.removeEventListener('scroll', this.handleViewportChange, { capture: true });
                window.removeEventListener('resize', this.handleViewportChange);
                this.listenersAttached = false;
            }
            if (this.bodyObserver) {
                this.bodyObserver.disconnect();
                this.bodyObserver = null;
            }
            if (this.rafId) {
                cancelAnimationFrame(this.rafId);
                this.rafId = 0;
            }
        }

        /**
         * 宿主页面移除节点后立刻回收对应的遮罩。
         * 只做 isConnected 检查（无布局开销），不做全量重定位——位置更新交给
         * scroll / resize / img load，避免在 x.com 这类高频变更的页面上每帧全量 layout。
         */
        handleMutations(mutations) {
            if (this.entries.size === 0) return;

            let removedImageNode = false;
            for (const mutation of mutations) {
                if (!mutation.removedNodes || mutation.removedNodes.length === 0) continue;
                for (const node of mutation.removedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE) continue;
                    if (node.tagName === 'IMG' || (typeof node.querySelector === 'function' && node.querySelector('img'))) {
                        removedImageNode = true;
                        break;
                    }
                }
                if (removedImageNode) break;
            }
            if (!removedImageNode) return;

            for (const img of Array.from(this.entries.keys())) {
                if (!img.isConnected) {
                    this.onImageDetached(img);
                    this.removeDownloadButton(img);
                }
            }
        }

        scheduleSync() {
            if (this.rafId || this.entries.size === 0) return;
            this.rafId = requestAnimationFrame(() => {
                this.rafId = 0;
                this.syncAll();
            });
        }

        syncAll() {
            if (this.entries.size === 0) {
                this.teardownGlobalObservers();
                return;
            }
            for (const [img, entry] of Array.from(this.entries)) {
                this.syncEntry(img, entry);
            }
        }

        removeDownloadButton(img) {
            const entry = this.entries.get(img);
            if (!entry) return;

            if (entry.overlay && entry.overlay.parentNode) {
                entry.overlay.parentNode.removeChild(entry.overlay);
            }
            this.entries.delete(img);

            if (this.entries.size === 0) {
                this.teardownGlobalObservers();
            }
        }

        removeAllDownloadButtons() {
            for (const [img, entry] of Array.from(this.entries)) {
                if (entry.overlay && entry.overlay.parentNode) {
                    entry.overlay.parentNode.removeChild(entry.overlay);
                }
                this.entries.delete(img);
            }
            this.entries.clear();
            this.teardownGlobalObservers();
            this.removeOrphanOverlays();
        }

        /**
         * 清理未被跟踪的遗留遮罩（模块重启、脚本重复注入等历史残留）。
         * 只匹配本模块打上了 data-nws-overlay 的节点，不会误删批量下载弹窗里的同名样式容器。
         */
        removeOrphanOverlays() {
            document.querySelectorAll('[data-nws-overlay="true"]').forEach((el) => el.remove());
        }

        getDownloadButtonsCount() {
            return this.entries.size;
        }

        getAllDownloadableImages() {
            return Array.from(this.entries.keys());
        }

        getAllImages(root = document) {
            if (this.safeQuerySelectorAll) {
                return this.safeQuerySelectorAll('img', root);
            }
            return root.querySelectorAll('img');
        }
    }

    if (window.NWSModules) {
        window.NWSModules.ImageDownloaderView = ImageDownloaderView;
    }
})();
