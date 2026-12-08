use bytemuck::{Pod, Zeroable};
use gpu::{FULLSCREEN_SHADER_SOURCE, GpuContext};
use std::collections::HashMap;
use std::sync::Mutex;

const JFA_INIT_SHADER_SOURCE: &str = include_str!("shaders/jfa_init.wgsl");
const JFA_STEP_SHADER_SOURCE: &str = include_str!("shaders/jfa_step.wgsl");

pub struct SignedDistanceFieldTextures {
    pub inside_texture: wgpu::Texture,
    pub outside_texture: wgpu::Texture,
}

pub struct SdfPipeline {
    texture_bind_group_layout: wgpu::BindGroupLayout,
    uniform_bind_group_layout: wgpu::BindGroupLayout,
    init_pipeline: wgpu::RenderPipeline,
    step_pipeline: wgpu::RenderPipeline,
    /// Reusable per-pass uniform buffer, written with `Queue::write_buffer`
    /// instead of being reallocated (as a mapped buffer) per pass.
    ///
    /// Behind a [`Mutex`] because the apply entry points are `&self`.
    uniforms: Mutex<gpu::UniformBufferPool<wgpu::Buffer>>,
    /// Idle jump-flood intermediates keyed by `(width, height)`, at most
    /// [`MAX_POOLED_INTERMEDIATE_TEXTURES_PER_SIZE`] per size.
    ///
    /// Only the texture `run_jfa` does *not* return is ever stored here:
    /// it is released after the step loop and may be handed to the next
    /// jump-flood call as its (write-first) intermediate. The returned
    /// texture stays caller-owned and is never pooled, so a later call
    /// cannot record a write over a texture an earlier pass still reads
    /// in the same encoder. Behind a [`Mutex`] because the apply entry
    /// points are `&self`.
    intermediate_textures: Mutex<HashMap<(u32, u32), Vec<wgpu::Texture>>>,
}

/// Maximum idle intermediate textures retained per `(width, height)` size.
const MAX_POOLED_INTERMEDIATE_TEXTURES_PER_SIZE: usize = 2;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct JfaInitUniformBuffer {
    resolution: [f32; 2],
    invert: f32,
    _padding: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct JfaStepUniformBuffer {
    resolution: [f32; 2],
    step_size: f32,
    _padding: f32,
}

impl SdfPipeline {
    pub fn new(context: &GpuContext) -> Self {
        let device = context.device();
        let texture_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("gpu-sdf-texture-bind-group-layout"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            multisampled: false,
                            view_dimension: wgpu::TextureViewDimension::D2,
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
        let uniform_bind_group_layout =
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("gpu-sdf-uniform-bind-group-layout"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("gpu-sdf-pipeline-layout"),
            bind_group_layouts: &[
                Some(&texture_bind_group_layout),
                Some(&uniform_bind_group_layout),
            ],
            immediate_size: 0,
        });
        let vertex_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-sdf-fullscreen-shader"),
            source: wgpu::ShaderSource::Wgsl(FULLSCREEN_SHADER_SOURCE.into()),
        });
        let init_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-jfa-init-shader"),
            source: wgpu::ShaderSource::Wgsl(JFA_INIT_SHADER_SOURCE.into()),
        });
        let step_shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("gpu-jfa-step-shader"),
            source: wgpu::ShaderSource::Wgsl(JFA_STEP_SHADER_SOURCE.into()),
        });
        let init_pipeline = create_pipeline(
            device,
            "gpu-jfa-init-pipeline",
            &pipeline_layout,
            &vertex_shader_module,
            &init_shader_module,
            context.texture_format(),
        );
        let step_pipeline = create_pipeline(
            device,
            "gpu-jfa-step-pipeline",
            &pipeline_layout,
            &vertex_shader_module,
            &step_shader_module,
            context.texture_format(),
        );

        Self {
            texture_bind_group_layout,
            uniform_bind_group_layout,
            init_pipeline,
            step_pipeline,
            uniforms: Mutex::new(gpu::UniformBufferPool::default()),
            intermediate_textures: Mutex::new(HashMap::new()),
        }
    }

    pub fn compute_signed_distance_field(
        &self,
        context: &GpuContext,
        source_texture: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> SignedDistanceFieldTextures {
        let mut encoder =
            context
                .device()
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("gpu-sdf-command-encoder"),
                });
        let textures = self.compute_signed_distance_field_with_encoder(
            context,
            &mut encoder,
            source_texture,
            width,
            height,
        );
        context.queue().submit([encoder.finish()]);
        textures
    }

    pub fn compute_signed_distance_field_with_encoder(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source_texture: &wgpu::Texture,
        width: u32,
        height: u32,
    ) -> SignedDistanceFieldTextures {
        // No feather band is known on this path: `0.0` keeps the full
        // halving range (see `jfa_start_step`), exactly as before.
        self.compute_signed_distance_field_with_encoder_and_feather_half(
            context,
            encoder,
            source_texture,
            width,
            height,
            0.0,
        )
    }

    /// Like [`Self::compute_signed_distance_field_with_encoder`], but the
    /// jump-flood steps are capped from `feather_half` (in pixels, the
    /// distance at which the feather's `smoothstep` saturates): steps
    /// larger than the capped start step are skipped. A zero, negative,
    /// or NaN `feather_half` runs the full halving range, unchanged.
    pub fn compute_signed_distance_field_with_encoder_and_feather_half(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source_texture: &wgpu::Texture,
        width: u32,
        height: u32,
        feather_half: f32,
    ) -> SignedDistanceFieldTextures {
        SignedDistanceFieldTextures {
            inside_texture: self.run_jfa(
                context,
                encoder,
                source_texture,
                width,
                height,
                false,
                feather_half,
            ),
            outside_texture: self.run_jfa(
                context,
                encoder,
                source_texture,
                width,
                height,
                true,
                feather_half,
            ),
        }
    }

    fn run_jfa(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        source_texture: &wgpu::Texture,
        width: u32,
        height: u32,
        is_inverted: bool,
        feather_half: f32,
    ) -> wgpu::Texture {
        let ping_texture = context.create_render_texture(width, height, "gpu-jfa-ping-texture");
        // One intermediate comes from the pool when possible; whichever
        // of the pair is not returned below goes back into it.
        let pong_texture = self.acquire_intermediate_texture(context, width, height);

        self.run_pass(
            context,
            encoder,
            source_texture,
            &ping_texture,
            &self.init_pipeline,
            bytemuck::bytes_of(&JfaInitUniformBuffer {
                resolution: [width as f32, height as f32],
                invert: if is_inverted { 1.0 } else { 0.0 },
                _padding: 0.0,
            }),
        );

        let mut source_is_ping = true;
        let steps = (width.max(height) as f32).log2().ceil() as u32;
        // Skip only the largest steps: `jfa_start_step` clamps to the
        // full step range computed above, so a zero/NaN feather (and any
        // feather at least as large as the image) keeps every pass.
        let start_step = jfa_start_step(feather_half, width.max(height));
        for step_index in (0..steps).rev() {
            let step_size = 2u32.pow(step_index).max(1);
            if step_size > start_step {
                continue;
            }
            let input_texture = if source_is_ping {
                &ping_texture
            } else {
                &pong_texture
            };
            let output_texture = if source_is_ping {
                &pong_texture
            } else {
                &ping_texture
            };
            self.run_pass(
                context,
                encoder,
                input_texture,
                output_texture,
                &self.step_pipeline,
                bytemuck::bytes_of(&JfaStepUniformBuffer {
                    resolution: [width as f32, height as f32],
                    step_size: step_size as f32,
                    _padding: 0.0,
                }),
            );
            source_is_ping = !source_is_ping;
        }

        // Only the non-returned texture is pooled (after the step loop,
        // where nothing reads it any more); the returned texture keeps
        // its existing caller ownership untouched.
        if source_is_ping {
            self.release_intermediate_texture(width, height, pong_texture);
            ping_texture
        } else {
            self.release_intermediate_texture(width, height, ping_texture);
            pong_texture
        }
    }

    /// Takes an idle pooled texture of `(width, height)`, or creates the
    /// `gpu-jfa-pong-texture` intermediate fresh when the pool has none.
    fn acquire_intermediate_texture(
        &self,
        context: &GpuContext,
        width: u32,
        height: u32,
    ) -> wgpu::Texture {
        let pooled = self
            .intermediate_textures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get_mut(&(width, height))
            .and_then(Vec::pop);
        pooled
            .unwrap_or_else(|| context.create_render_texture(width, height, "gpu-jfa-pong-texture"))
    }

    /// Returns a non-returned intermediate to the pool, unless the size
    /// already holds [`MAX_POOLED_INTERMEDIATE_TEXTURES_PER_SIZE`]
    /// textures, in which case it is dropped as before.
    fn release_intermediate_texture(&self, width: u32, height: u32, texture: wgpu::Texture) {
        let mut pool = self
            .intermediate_textures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let idle = pool.entry((width, height)).or_default();
        if idle.len() < MAX_POOLED_INTERMEDIATE_TEXTURES_PER_SIZE {
            idle.push(texture);
        }
    }

    /// Returns every uniform buffer the previous frame borrowed to the free
    /// list.
    ///
    /// Frame-boundary recycle only: one SDF computation records a seed pass
    /// plus `log2(max(w,h))` jump-flood steps into the caller's encoder, and
    /// those draws are submitted together at the end of the frame, so
    /// recycling between acquires would let a later step's `write_buffer`
    /// clobber an earlier step's uniforms before the encoder runs. The
    /// compositor drives this through
    /// [`MaskFeatherPipeline::recycle_frame`].
    pub fn recycle_frame(&self) {
        self.uniforms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .recycle_frame();
    }

    fn run_pass(
        &self,
        context: &GpuContext,
        encoder: &mut wgpu::CommandEncoder,
        input_texture: &wgpu::Texture,
        output_texture: &wgpu::Texture,
        pipeline: &wgpu::RenderPipeline,
        uniform_buffer_bytes: &[u8],
    ) {
        let input_view = input_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let output_view = output_texture.create_view(&wgpu::TextureViewDescriptor::default());
        let texture_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("gpu-sdf-texture-bind-group"),
                layout: &self.texture_bind_group_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&input_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(context.nearest_sampler()),
                    },
                ],
            });
        let uniform_buffer = {
            let mut uniforms = self
                .uniforms
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            // No recycle here: one SDF computation runs `log2(max(w,h))` JFA
            // steps through this method inside a single encoder, so a recycle
            // would hand step N+1 the buffer step N's draw still reads.
            uniforms.acquire_uniform(
                context,
                uniform_buffer_bytes.len() as u64,
                "gpu-sdf-uniform-buffer",
                uniform_buffer_bytes,
            )
        };
        let uniform_bind_group = context
            .device()
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("gpu-sdf-uniform-bind-group"),
                layout: &self.uniform_bind_group_layout,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buffer.as_entire_binding(),
                }],
            });

        {
            let mut render_pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("gpu-sdf-render-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &output_view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::WHITE),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                occlusion_query_set: None,
                timestamp_writes: None,
                multiview_mask: None,
            });
            render_pass.set_pipeline(pipeline);
            render_pass.set_vertex_buffer(0, context.fullscreen_quad().slice(..));
            render_pass.set_bind_group(0, &texture_bind_group, &[]);
            render_pass.set_bind_group(1, &uniform_bind_group, &[]);
            render_pass.draw(0..6, 0..1);
        }
    }
}

/// Largest jump-flood step size to *start* halving from for a feather
/// band of `feather_half` pixels on an image whose largest dimension is
/// `max_dim`.
///
/// The result is the highest power of two `<= max(2 * feather_half, 1)`,
/// clamped to the full range the uncapped loop uses (half-open at the
/// top: for `max_dim > 1` the largest step is the highest power of two
/// strictly below `max_dim`, matching `ceil(log2(max_dim))` steps of
/// `2^(steps-1) ..= 1`). Only distances within `feather_half` of the
/// mask edge affect the feather output — the distance shader's
/// `smoothstep` saturates outside `±feather_half` — so steps larger
/// than the band are skipped.
///
/// Conservative guards: a zero, negative, or NaN `feather_half` returns
/// the full-range maximum step, so the hard-edge path runs exactly the
/// passes it always has; and a feather at least as large as the image
/// clamps back to that same maximum, keeping the full steps.
fn jfa_start_step(feather_half: f32, max_dim: u32) -> u32 {
    let full_max_step = if max_dim <= 1 {
        1
    } else {
        // Highest power of two <= `max_dim - 1` (see doc comment).
        1u32 << (31 - (max_dim - 1).leading_zeros())
    };
    if !(feather_half > 0.0) {
        return full_max_step;
    }
    let needed = feather_half as f64 * 2.0;
    let mut step = 1u32;
    while step < full_max_step && step as f64 * 2.0 <= needed {
        step *= 2;
    }
    step
}

fn create_pipeline(
    device: &wgpu::Device,
    label: &'static str,
    layout: &wgpu::PipelineLayout,
    vertex_shader_module: &wgpu::ShaderModule,
    fragment_shader_module: &wgpu::ShaderModule,
    texture_format: wgpu::TextureFormat,
) -> wgpu::RenderPipeline {
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(label),
        layout: Some(layout),
        vertex: wgpu::VertexState {
            module: vertex_shader_module,
            entry_point: Some("vertex_main"),
            buffers: &[wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<[f32; 2]>() as u64,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &[wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x2,
                    offset: 0,
                    shader_location: 0,
                }],
            }],
            compilation_options: wgpu::PipelineCompilationOptions::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: fragment_shader_module,
            entry_point: Some("fragment_main"),
            targets: &[Some(wgpu::ColorTargetState {
                format: texture_format,
                blend: None,
                write_mask: wgpu::ColorWrites::ALL,
            })],
            compilation_options: wgpu::PipelineCompilationOptions::default(),
        }),
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    })
}

#[cfg(test)]
mod tests {
    use super::jfa_start_step;

    #[test]
    fn jfa_start_step_caps_by_feather_and_clamps_to_the_full_range() {
        // (max_dim, expected start step per feather_half)
        // feather_half values are 0, 1, 2, 20, 1000 in that order. The
        // full-range maxima are the largest steps the uncapped loop
        // uses today: 512 for 640, 1024 for 1920, 2048 for 3840.
        let cases: [(u32, [u32; 5]); 3] = [
            (640, [512, 2, 4, 32, 512]),
            (1920, [1024, 2, 4, 32, 1024]),
            (3840, [2048, 2, 4, 32, 1024]),
        ];
        let feather_halves = [0.0f32, 1.0, 2.0, 20.0, 1000.0];
        for (max_dim, expected_by_feather) in cases {
            for (feather_half, expected) in feather_halves.iter().zip(expected_by_feather.iter()) {
                let step = jfa_start_step(*feather_half, max_dim);
                assert!(
                    step.is_power_of_two(),
                    "feather_half={feather_half} max_dim={max_dim} must start at a power of two, got {step}"
                );
                assert_eq!(
                    step, *expected,
                    "feather_half={feather_half} max_dim={max_dim}"
                );
            }
        }
    }

    #[test]
    fn jfa_start_step_keeps_the_full_range_for_disabled_or_huge_feathers() {
        // Hard-edge and degenerate feathers never truncate any pass.
        assert_eq!(jfa_start_step(0.0, 1920), 1024);
        assert_eq!(jfa_start_step(-3.0, 1920), 1024);
        assert_eq!(jfa_start_step(f32::NAN, 1920), 1024);
        assert_eq!(jfa_start_step(f32::INFINITY, 640), 512);
        // Sub-pixel bands still run the final step-1 pass; a 1px image
        // clamps to its (only) step size whatever the feather.
        assert_eq!(jfa_start_step(0.25, 3840), 1);
        assert_eq!(jfa_start_step(20.0, 1), 1);
        assert_eq!(jfa_start_step(0.0, 1), 1);
    }
}
