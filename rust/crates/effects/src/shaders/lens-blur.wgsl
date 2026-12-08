struct EffectUniforms {
    resolution: vec2<f32>,
    direction: vec2<f32>,
    scalars: vec4<f32>,
};

@group(0) @binding(0) var u_texture: texture_2d<f32>;
@group(0) @binding(1) var u_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;

const SAMPLES: i32 = 16;

@fragment
fn fragment_main(@builtin(position) frag_coord: vec4<f32>) -> @location(0) vec4<f32> {
    let uv = frag_coord.xy / uniforms.resolution;
    let amount = clamp(uniforms.scalars.x, 0.0, 1.0);
    if (amount < 0.001) {
        return textureSample(u_texture, u_sampler, uv);
    }
    // Ring radius in PIXELS (up to 4% of frame width), converted to UV by
    // the per-axis texel size. The previous form multiplied a UV-space
    // radius by texel size again, capping offsets at 0.04 texels — a
    // near-identity blur that still paid for 16 taps.
    let radius_px = amount * 0.04 * uniforms.resolution.x;
    let pixel = vec2<f32>(1.0) / uniforms.resolution;

    var accum = textureSample(u_texture, u_sampler, uv);
    for (var i: i32 = 0; i < SAMPLES; i = i + 1) {
        let angle = 6.2831853 * f32(i) / f32(SAMPLES);
        let offset = vec2<f32>(cos(angle), sin(angle)) * radius_px;
        let sample_uv = uv + offset * pixel;
        accum = accum + textureSample(u_texture, u_sampler, clamp(sample_uv, vec2<f32>(0.0), vec2<f32>(1.0)));
    }
    return accum / f32(SAMPLES + 1);
}
