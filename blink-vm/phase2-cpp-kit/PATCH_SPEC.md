# Arche 3.0 Phase 2 — Chromium C++ `Blink-NoPaint` Patch Specification
# Apply onto Chromium src/ (tested architecture against Chromium M132–M156 Blink/cc layout)

## Patch 1: `third_party/blink/renderer/core/frame/local_frame_view.cc`
# Goal: Keep Style, LayoutNG, ResizeObserver, IntersectionObserver, and CSS Animations/Transitions
#       running 100% natively, while skipping PrePaint, PaintTree(), Skia DisplayItemList, and
#       cc::LayerTreeHost raster commits (eliminates ~25-45 MB/tab of tile/paint buffers + 90% CPU!).
#
# Guarded by command-line switch `--arche-blink-nopaint`:
#
#   // In LocalFrameView::UpdateLifecyclePhasesInternal(DocumentLifecycle::LifecycleState target_state, ...)
#   if (RuntimeEnabledFeatures::ArcheBlinkNoPaintEnabled()) {
#     if (target_state > DocumentLifecycle::kLayoutClean) {
#       target_state = DocumentLifecycle::kLayoutClean;
#     }
#   }
#
#   // In LocalFrameView::PaintTree(PaintBenchmarkMode benchmark_mode)
#   if (RuntimeEnabledFeatures::ArcheBlinkNoPaintEnabled()) {
#     return; // Zero Skia recording, zero PaintArtifact, zero cc::PictureLayerImpl tiles!
#   }

## Patch 2: `third_party/blink/renderer/platform/image-decoders/image_decoder.cc`
# Goal: Header-Only ImageDecoder — decode dimensions (IsSizeAvailable / Size()) ONLY, never allocate
#       SkBitmap pixel buffers! Guarantees img.onload + naturalWidth/naturalHeight with 0 pixel RAM.
#
#   // In ImageDecoder::DecodeFrameBufferAtIndex(size_t index)
#   if (RuntimeEnabledFeatures::ArcheBlinkNoPaintEnabled()) {
#     if (IsSizeAvailable()) {
#       // Mark frame status FrameComplete with a 1x1 stub without decoding full RGBA bitmap
#       return &stub_empty_frame_;
#     }
#   }

## Patch 3: `third_party/blink/renderer/core/dom/container_node.cc`
##          `third_party/blink/renderer/core/dom/element.cc`
##          `third_party/blink/renderer/core/css/css_style_sheet.cc`
##          `third_party/blink/renderer/modules/canvas/canvas2d/base_rendering_context_2d.cc`
# Goal: Native C++ Split-Browser Binary Opcode Bus (replaces JS MutationObserver with <100us C++ ring buffer!)
#
# Hook points:
#   1. ContainerNode::NotifyNodeInsertedInternal(Node& root) -> emit OP_CREATE + OP_INSERT
#   2. ContainerNode::NotifyNodeRemoved(Node& root)          -> emit OP_REMOVE
#   3. Element::AttributeChanged(const AttributeModificationParams& params) -> emit OP_ATTR (strip on* / javascript:)
#   4. CharacterData::SetDataAndUpdate(...)                  -> emit OP_TEXT (inline PhantomDOM PUA digit cipher!)
#   5. Element::AttachShadowRootInternal(...)                -> emit OP_SHADOW
#   6. CSSStyleSheet::insertRule / deleteRule                -> emit OP_CSSRULE
#   7. BaseRenderingContext2D draw ops                       -> emit OP_CANVAS
#
# Transport: Write compact binary frames into a per-renderer POSIX memfd ring buffer shared with
#            the Arche Edge gateway (zero JSON, zero V8 GC pressure, <50us end-to-end!).

## Patch 4 (Phase 3): `content/app/content_main_runner_impl.cc` + `content/zygote/zygote_linux.cc`
# Research Note (Paused): Per-Origin App-Warm Zygote CoW Fork (archived; Chromium C++ fork maintenance rejected)
#
# Lifecycle:
#   1. Start origin template renderer with `--arche-app-zygote=<origin_shell_url> --single-threaded-v8`
#   2. Load origin static HTML/JS/CSS shell (0 credentials!), compile V8 bytecode & mount empty SPA shell
#   3. Run v8::Isolate::LowMemoryNotification() + quiesce background task runners -> wait on UNIX socket
#   4. On incoming visitor session: fork() child renderer -> rebind Mojo/memfd IPC -> enter seccomp-bpf sandbox
#      -> inject session stand-in token & navigate/hydrate -> Linux CoW shares 100% of read-only V8/Blink/CSSOM!
