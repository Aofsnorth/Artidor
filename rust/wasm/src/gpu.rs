#![cfg(target_arch = "wasm32")]

use std::cell::{Cell, RefCell};

use effects::EffectPipeline;
use gpu::{GpuContext, wgpu};
use js_sys::{Object, Reflect};
use masks::MaskFeatherPipeline;
use serde::Deserialize;
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};

pub(crate) struct GpuRuntime {
    pub(crate) context: GpuContext,
    pub(crate) effects: EffectPipeline,
    pub(crate) masks: MaskFeatherPipeline,
    /// Pooled imported source texture for `applyEffectPasses`, keyed by its
    /// `(width, height)`. A single entry is enough — the export renders one
    /// effect chain at a time — and it bounds the retained memory to one
    /// frame-sized texture. Replaced (dropping the old texture) when the
    /// size changes.
    pooled_effects_source_texture: RefCell<Option<(u32, u32, wgpu::Texture)>>,
}

impl GpuRuntime {
    /// Returns a texture holding `source` at `width` x `height`, reusing the
    /// pooled texture when it already matches that size instead of allocating
    /// a fresh one per call (as `import_external_image` did on every
    /// `applyEffectPasses`). On a size change the stale entry is replaced by
    /// a newly imported texture.
    pub(crate) fn effects_source_texture(
        &self,
        source: &wgpu::ExternalImageSource,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        // Clone the handle out and drop the borrow before copying: holding a
        // `RefCell` borrow across a wgpu call would strand it on a wasm panic
        // (no destructors run). The clone keeps the pooled texture alive for
        // the caller alongside the pooled entry.
        let reusable = self
            .pooled_effects_source_texture
            .borrow()
            .as_ref()
            .filter(|(pooled_width, pooled_height, _)| {
                *pooled_width == width && *pooled_height == height
            })
            .map(|(_, _, texture)| texture.clone());
        if let Some(texture) = reusable {
            copy_external_image_into(&self.context, source, &texture, width, height);
            return texture;
        }

        let texture = import_external_image(
            &self.context,
            source,
            width,
            height,
            "effects-input-texture",
        );
        *self.pooled_effects_source_texture.borrow_mut() = Some((width, height, texture.clone()));
        texture
    }
}

/// Fallback limit used before `initializeGpu` has read the real device limit.
/// 8192 is WebGPU's default `maxTextureDimension2D`.
const DEFAULT_MAX_TEXTURE_DIMENSION_2D: u32 = 8192;

thread_local! {
    static GPU_RUNTIME: RefCell<Option<GpuRuntime>> = const { RefCell::new(None) };
    /// Device limit captured at initialization so the JS-boundary readers can
    /// reject oversized dimensions before they reach texture creation.
    static MAX_TEXTURE_DIMENSION_2D: Cell<u32> =
        const { Cell::new(DEFAULT_MAX_TEXTURE_DIMENSION_2D) };
}

#[wasm_bindgen(js_name = initializeGpu)]
pub async fn initialize_gpu() -> Result<(), JsValue> {
    console_error_panic_hook::set_once();

    if GPU_RUNTIME.with(|runtime| runtime.borrow().is_some()) {
        return Ok(());
    }

    let context = GpuContext::new()
        .await
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    MAX_TEXTURE_DIMENSION_2D.with(|max| {
        max.set(context.device().limits().max_texture_dimension_2d);
    });
    let effects = EffectPipeline::new(&context);
    let masks = MaskFeatherPipeline::new(&context);

    GPU_RUNTIME.with(|runtime| {
        runtime.replace(Some(GpuRuntime {
            context,
            effects,
            masks,
            pooled_effects_source_texture: RefCell::new(None),
        }));
    });

    Ok(())
}

/// Drop the current GPU runtime so the next `initializeGpu` call creates a
/// fresh device. Used to recover from device-lost errors.
#[wasm_bindgen(js_name = destroyGpu)]
pub fn destroy_gpu() {
    GPU_RUNTIME.with(|runtime| {
        runtime.replace(None);
    });
    MAX_TEXTURE_DIMENSION_2D.with(|max| max.set(DEFAULT_MAX_TEXTURE_DIMENSION_2D));
}

/// Run `action` against the GPU runtime.
///
/// Uses the same take/restore pattern as [`take_gpu_runtime`]'s other
/// callers rather than holding a `RefCell` borrow across `action`: wasm
/// panics do not run Rust destructors, so a borrow left held across a
/// panicking wgpu call is stranded forever and every later access panics
/// with `RefCell already borrowed`. Taking the value OUT means a panic
/// leaves the cell empty — a recoverable "not initialized" state that the
/// JS-side recovery already handles — instead of permanently poisoned.
pub(crate) fn with_gpu_runtime<T>(
    action: impl FnOnce(&GpuRuntime) -> Result<T, JsValue>,
) -> Result<T, JsValue> {
    let Some(gpu_runtime) = take_gpu_runtime() else {
        return Err(JsValue::from_str(
            "GPU context not initialized. Call initializeGpu() first.",
        ));
    };
    let result = action(&gpu_runtime);
    restore_gpu_runtime(gpu_runtime);
    result
}

/// Take the GPU runtime OUT of its cell, leaving it empty.
///
/// wasm panics do not run Rust destructors, so any `RefCell` borrow held
/// across a panicking wgpu call is stranded forever — every later access
/// panics with `RefCell already borrowed`. Callers that drive panicky GPU
/// work (`uploadTexture`, `renderFrame`) use this plus
/// [`restore_gpu_runtime`] instead of [`with_gpu_runtime`]: the cells are
/// empty while the risky code runs, so a panic leaves them empty (a
/// recoverable "not initialized" state) rather than stuck-borrowed.
pub(crate) fn take_gpu_runtime() -> Option<GpuRuntime> {
    GPU_RUNTIME.with(|runtime| runtime.replace(None))
}

/// Put a runtime taken by [`take_gpu_runtime`] back into its cell.
pub(crate) fn restore_gpu_runtime(runtime: GpuRuntime) {
    GPU_RUNTIME.with(|cell| cell.replace(Some(runtime)));
}

pub(crate) fn import_external_image(
    context: &GpuContext,
    source: &wgpu::ExternalImageSource,
    width: u32,
    height: u32,
    label: &'static str,
) -> wgpu::Texture {
    context.import_external_image(source, width, height, label)
}

/// Refresh an existing texture with new pixels instead of allocating one.
///
/// A video layer uploads every frame, and its source object identity changes
/// every frame (rotating decode canvas pool), so the compositor's
/// identity-based upload dedupe can never skip it. Allocating a full
/// frame-sized GPU texture per upload churned VRAM 60x/second.
pub(crate) fn copy_external_image_into(
    context: &GpuContext,
    source: &wgpu::ExternalImageSource,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) {
    context.copy_external_image_into(source, texture, width, height)
}

pub(crate) fn render_texture_to_canvas(
    context: &GpuContext,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
) -> Result<wgpu::web_sys::OffscreenCanvas, JsValue> {
    let canvas = wgpu::web_sys::OffscreenCanvas::new(width, height)?;
    context
        .render_texture_to_offscreen_canvas(texture, &canvas, width, height)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    Ok(canvas)
}

pub(crate) fn read_property(object: &Object, name: &str) -> Result<JsValue, JsValue> {
    Reflect::get(object, &JsValue::from_str(name))
        .map_err(|_| JsValue::from_str(&format!("Missing property '{name}'")))
}

pub(crate) fn read_external_image_source(
    object: &Object,
    name: &str,
) -> Result<wgpu::ExternalImageSource, JsValue> {
    parse_external_image_source(read_property(object, name)?)
}

pub(crate) fn parse_external_image_source(
    value: JsValue,
) -> Result<wgpu::ExternalImageSource, JsValue> {
    if let Some(bitmap) = value.dyn_ref::<wgpu::web_sys::ImageBitmap>() {
        return Ok(wgpu::ExternalImageSource::ImageBitmap(bitmap.clone()));
    }
    if let Some(image) = value.dyn_ref::<wgpu::web_sys::HtmlImageElement>() {
        return Ok(wgpu::ExternalImageSource::HTMLImageElement(image.clone()));
    }
    if let Some(video) = value.dyn_ref::<wgpu::web_sys::HtmlVideoElement>() {
        return Ok(wgpu::ExternalImageSource::HTMLVideoElement(video.clone()));
    }
    if let Some(canvas) = value.dyn_ref::<wgpu::web_sys::HtmlCanvasElement>() {
        return Ok(wgpu::ExternalImageSource::HTMLCanvasElement(canvas.clone()));
    }
    if let Some(canvas) = value.dyn_ref::<wgpu::web_sys::OffscreenCanvas>() {
        return Ok(wgpu::ExternalImageSource::OffscreenCanvas(canvas.clone()));
    }
    if let Some(data) = value.dyn_ref::<wgpu::web_sys::ImageData>() {
        return Ok(wgpu::ExternalImageSource::ImageData(data.clone()));
    }

    Err(JsValue::from_str(
        "source must be an ImageBitmap, HTMLImageElement, HTMLVideoElement, HTMLCanvasElement, OffscreenCanvas, or ImageData",
    ))
}

/// Reads a texture dimension from a JS options object.
///
/// Dimensions must be finite whole numbers in `1..=maxTextureDimension2D`.
/// Accepting the raw `as u32` cast would turn `NaN`/negatives into `0` and
/// huge values into `u32::MAX`, which fail later inside texture/canvas
/// creation rather than as a clear error here.
pub(crate) fn read_u32_property(object: &Object, name: &str) -> Result<u32, JsValue> {
    let value = read_property(object, name)?;
    let Some(number) = value.as_f64() else {
        return Err(JsValue::from_str(&format!(
            "Property '{name}' must be a number"
        )));
    };
    let max = MAX_TEXTURE_DIMENSION_2D.with(Cell::get);
    GpuContext::validate_texture_dimension(number, max).ok_or_else(|| {
        JsValue::from_str(&format!(
            "Property '{name}' must be an integer in 1..={max}, got {number}"
        ))
    })
}

pub(crate) fn read_f32_property(object: &Object, name: &str) -> Result<f32, JsValue> {
    let value = read_property(object, name)?;
    let Some(number) = value.as_f64() else {
        return Err(JsValue::from_str(&format!(
            "Property '{name}' must be a number"
        )));
    };
    Ok(number as f32)
}

pub(crate) fn read_serde_property<T>(object: &Object, name: &str) -> Result<T, JsValue>
where
    T: for<'de> Deserialize<'de>,
{
    let value = read_property(object, name)?;
    serde_wasm_bindgen::from_value(value)
        .map_err(|error| JsValue::from_str(&format!("Invalid property '{name}': {error}")))
}
