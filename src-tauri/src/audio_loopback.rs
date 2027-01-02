use serde::Serialize;
use std::f32::consts::PI;

#[cfg(target_os = "windows")]
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};
#[cfg(target_os = "windows")]
use std::time::{Duration, Instant};

pub const FFT_SIZE: usize = 1024;
pub const FREQ_BINS_OUT: usize = 64;
pub const WAVE_SAMPLES_OUT: usize = 128;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTelemetry {
    pub supported: bool,
    pub active_signal: bool,
    pub bass: f32,
    pub mid: f32,
    pub high: f32,
    pub rms: f32,
    pub beat_pulse: f32,
    pub is_beat: bool,
    pub freq: Vec<u8>,
    pub wave: Vec<u8>,
    pub sample_rate: u32,
    pub seq: u64,
}

impl AudioTelemetry {
    pub fn inactive(supported: bool) -> Self {
        Self {
            supported,
            active_signal: false,
            bass: 0.0,
            mid: 0.0,
            high: 0.0,
            rms: 0.0,
            beat_pulse: 0.0,
            is_beat: false,
            freq: vec![0u8; FREQ_BINS_OUT],
            wave: vec![128u8; WAVE_SAMPLES_OUT],
            sample_rate: 48_000,
            seq: 0,
        }
    }
}

/// Pure-Rust real-time DSP analyzer + adaptive kick/flux beat detector.
pub struct BeatFftAnalyzer {
    hann: [f32; FFT_SIZE],
    history: [f32; 48],
    hist_idx: usize,
    hist_filled: usize,
    prev_sub_bass: f32,
    smooth_bass: f32,
    smooth_mid: f32,
    smooth_high: f32,
    beat_pulse: f32,
    last_beat_ms: f64,
    elapsed_ms: f64,
    last_hist_push_ms: f64,
    seq: u64,
}

impl BeatFftAnalyzer {
    pub fn new() -> Self {
        let mut hann = [0.0f32; FFT_SIZE];
        for (i, w) in hann.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (2.0 * PI * i as f32 / (FFT_SIZE - 1) as f32).cos());
        }
        Self {
            hann,
            history: [0.0; 48],
            hist_idx: 0,
            hist_filled: 0,
            prev_sub_bass: 0.0,
            smooth_bass: 0.0,
            smooth_mid: 0.0,
            smooth_high: 0.0,
            beat_pulse: 0.0,
            last_beat_ms: -1000.0,
            elapsed_ms: 0.0,
            last_hist_push_ms: -100.0,
            seq: 0,
        }
    }

    pub fn analyze(
        &mut self,
        pcm_mono: &[f32; FFT_SIZE],
        sample_rate: u32,
        dt_sec: f32,
    ) -> AudioTelemetry {
        let dt = dt_sec.clamp(0.002, 0.1);
        self.elapsed_ms += (dt as f64) * 1000.0;
        self.seq = self.seq.wrapping_add(1);

        let sr = sample_rate.max(8_000) as f32;

        // Time-domain RMS + output waveform
        let mut sum_sq = 0.0f32;
        for &s in pcm_mono.iter() {
            sum_sq += s * s;
        }
        let rms = (sum_sq / FFT_SIZE as f32).sqrt().min(1.0);
        let active_signal = rms > 0.0025;

        let mut wave = Vec::with_capacity(WAVE_SAMPLES_OUT);
        let step = FFT_SIZE / WAVE_SAMPLES_OUT; // 4
        for i in 0..WAVE_SAMPLES_OUT {
            let s = pcm_mono[i * step];
            // Boost quiet listening levels gently into visible waveform while soft-clipping peaks
            let scaled = (s * 1.45).clamp(-1.0, 1.0);
            wave.push(((scaled * 127.0) + 128.0).round().clamp(0.0, 255.0) as u8);
        }

        // Hann-windowed 512-pt complex FFT (Cooley-Tukey radix-2 in place)
        let mut re = [0.0f32; FFT_SIZE];
        let mut im = [0.0f32; FFT_SIZE];
        for i in 0..FFT_SIZE {
            re[i] = pcm_mono[i] * self.hann[i];
        }
        fft_in_place(&mut re, &mut im);

        let nyquist_bins = FFT_SIZE / 2; // 256
        let hz_per_bin = sr / FFT_SIZE as f32;

        // Compute normalized magnitude spectrum with gentle high-frequency compensation
        let mut mag = [0.0f32; FFT_SIZE / 2];
        for k in 1..nyquist_bins {
            let raw = (re[k] * re[k] + im[k] * im[k]).sqrt() * (4.0 / FFT_SIZE as f32);
            let tilt = 1.0 + (k as f32 / nyquist_bins as f32) * 1.6;
            // Perceptual log compression so both punchy peaks and mid details stay crisp
            mag[k] = (raw * tilt * 3.8).ln_1p() / 2.2;
        }

        // Extract accurate frequency bands:
        // Sub-bass & kick fundamental: 35 Hz - 160 Hz
        // Mid / snare / vocal punch: 180 Hz - 2200 Hz
        // High / hats / brilliance: 2400 Hz - 14000 Hz
        let bass_lo = ((35.0 / hz_per_bin).floor() as usize).clamp(1, nyquist_bins - 1);
        let bass_hi = ((165.0 / hz_per_bin).ceil() as usize).clamp(bass_lo, nyquist_bins - 1);
        let mid_lo = ((180.0 / hz_per_bin).floor() as usize).clamp(bass_hi + 1, nyquist_bins - 1);
        let mid_hi = ((2200.0 / hz_per_bin).ceil() as usize).clamp(mid_lo, nyquist_bins - 1);
        let high_lo = ((2400.0 / hz_per_bin).floor() as usize).clamp(mid_hi + 1, nyquist_bins - 1);
        let high_hi = ((14000.0 / hz_per_bin).ceil() as usize).clamp(high_lo, nyquist_bins - 1);

        let sub_bass = peak_weighted_band(&mag[bass_lo..=bass_hi]).clamp(0.0, 1.0);
        let raw_mid = peak_weighted_band(&mag[mid_lo..=mid_hi]).clamp(0.0, 1.0);
        let raw_high = peak_weighted_band(&mag[high_lo..=high_hi]).clamp(0.0, 1.0);

        // Adaptive rolling beat onset detector (~750 ms sliding window, gated every ~16 ms)
        if self.elapsed_ms - self.last_hist_push_ms >= 15.0 {
            self.last_hist_push_ms = self.elapsed_ms;
            self.history[self.hist_idx] = sub_bass;
            self.hist_idx = (self.hist_idx + 1) % self.history.len();
            self.hist_filled = (self.hist_filled + 1).min(self.history.len());
        }

        let (mean, std_dev) = if self.hist_filled > 4 {
            let n = self.hist_filled as f32;
            let mean: f32 = self.history[..self.hist_filled].iter().sum::<f32>() / n;
            let var: f32 = self.history[..self.hist_filled]
                .iter()
                .map(|x| {
                    let d = x - mean;
                    d * d
                })
                .sum::<f32>()
                / n;
            (mean, var.sqrt())
        } else {
            (sub_bass * 0.85, 0.05)
        };

        let flux = (sub_bass - self.prev_sub_bass).max(0.0);
        self.prev_sub_bass = sub_bass;

        let cooldown_ok = (self.elapsed_ms - self.last_beat_ms) >= 135.0;
        let energy_hit = sub_bass > (mean * 1.24 + std_dev * 0.70 + 0.04).max(0.08);
        let flux_hit = flux > (mean * 0.34).max(0.045) && sub_bass > mean * 1.06 && rms > 0.015;
        let is_beat = active_signal && cooldown_ok && (energy_hit || flux_hit);

        if is_beat {
            self.last_beat_ms = self.elapsed_ms;
            let strength = ((sub_bass - mean) * 2.4 + flux * 2.6 + 0.62).clamp(0.65, 1.0);
            self.beat_pulse = self.beat_pulse.max(strength);
        } else {
            // Fast musical exponential decay (~105ms punch)
            self.beat_pulse *= (-dt * 9.5).exp();
            if self.beat_pulse < 0.005 {
                self.beat_pulse = 0.0;
            }
        }

        // Crisp envelope smoothing (fast attack, musical release)
        let bass_rate = if sub_bass > self.smooth_bass { 28.0 } else { 11.0 };
        let mid_rate = if raw_mid > self.smooth_mid { 24.0 } else { 12.0 };
        let high_rate = if raw_high > self.smooth_high { 28.0 } else { 14.0 };
        self.smooth_bass += (sub_bass - self.smooth_bass) * (dt * bass_rate).min(1.0);
        self.smooth_mid += (raw_mid - self.smooth_mid) * (dt * mid_rate).min(1.0);
        self.smooth_high += (raw_high - self.smooth_high) * (dt * high_rate).min(1.0);

        // Log-spaced 64-bin spectrum output from ~35 Hz to 16 kHz
        let mut freq = Vec::with_capacity(FREQ_BINS_OUT);
        let f_min = 35.0f32;
        let f_max = (sr * 0.44).min(16_000.0).max(4_000.0);
        for b in 0..FREQ_BINS_OUT {
            let t0 = b as f32 / FREQ_BINS_OUT as f32;
            let t1 = (b + 1) as f32 / FREQ_BINS_OUT as f32;
            let hz0 = f_min * (f_max / f_min).powf(t0);
            let hz1 = f_min * (f_max / f_min).powf(t1);
            let k0 = ((hz0 / hz_per_bin).floor() as usize).clamp(1, nyquist_bins - 1);
            let k1 = ((hz1 / hz_per_bin).ceil() as usize).clamp(k0, nyquist_bins - 1);
            let val = mag[k0..=k1]
                .iter()
                .copied()
                .fold(0.0f32, f32::max)
                .clamp(0.0, 1.0);
            freq.push((val * 255.0).round() as u8);
        }

        AudioTelemetry {
            supported: true,
            active_signal,
            bass: self.smooth_bass.clamp(0.0, 1.0),
            mid: self.smooth_mid.clamp(0.0, 1.0),
            high: self.smooth_high.clamp(0.0, 1.0),
            rms,
            beat_pulse: self.beat_pulse.clamp(0.0, 1.0),
            is_beat,
            freq,
            wave,
            sample_rate,
            seq: self.seq,
        }
    }
}

fn peak_weighted_band(slice: &[f32]) -> f32 {
    if slice.is_empty() {
        return 0.0;
    }
    let avg = slice.iter().sum::<f32>() / slice.len() as f32;
    let peak = slice.iter().copied().fold(0.0f32, f32::max);
    avg * 0.25 + peak * 0.75
}

pub fn fft_in_place(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    debug_assert!(n.is_power_of_two() && im.len() == n);

    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }

    let mut len = 2usize;
    while len <= n {
        let half = len >> 1;
        let angle = -2.0 * PI / len as f32;
        let wlen_re = angle.cos();
        let wlen_im = angle.sin();
        for start in (0..n).step_by(len) {
            let mut w_re = 1.0f32;
            let mut w_im = 0.0f32;
            for k in 0..half {
                let u_re = re[start + k];
                let u_im = im[start + k];
                let v_re = re[start + k + half] * w_re - im[start + k + half] * w_im;
                let v_im = re[start + k + half] * w_im + im[start + k + half] * w_re;
                re[start + k] = u_re + v_re;
                im[start + k] = u_im + v_im;
                re[start + k + half] = u_re - v_re;
                im[start + k + half] = u_im - v_im;
                let next_w_re = w_re * wlen_re - w_im * wlen_im;
                w_im = w_re * wlen_im + w_im * wlen_re;
                w_re = next_w_re;
            }
        }
        len <<= 1;
    }
}

/// Mix multi-channel interleaved PCM samples (float32 or pcm16/pcm32) down to mono floats.
pub fn decode_frames_to_mono(
    data: &[u8],
    frames: usize,
    channels: usize,
    bits_per_sample: usize,
    is_float: bool,
    out: &mut Vec<f32>,
) {
    out.clear();
    if frames == 0 || channels == 0 {
        return;
    }
    let bytes_per_sample = (bits_per_sample / 8).max(1);
    let block_align = channels * bytes_per_sample;
    let avail_frames = (data.len() / block_align).min(frames);
    out.reserve(avail_frames);

    for f in 0..avail_frames {
        let base = f * block_align;
        let mut sum = 0.0f32;
        for ch in 0..channels {
            let off = base + ch * bytes_per_sample;
            let s = if is_float && bits_per_sample == 32 {
                f32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]])
            } else if !is_float && bits_per_sample == 16 {
                i16::from_le_bytes([data[off], data[off + 1]]) as f32 / 32768.0
            } else if !is_float && bits_per_sample == 32 {
                i32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]) as f32
                    / 2147483648.0
            } else {
                0.0
            };
            sum += s;
        }
        out.push((sum / channels as f32).clamp(-1.0, 1.0));
    }
}

#[cfg(target_os = "windows")]
mod win_wasapi {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C, packed)]
    struct WaveFormatEx {
        w_format_tag: u16,
        n_channels: u16,
        n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32,
        n_block_align: u16,
        w_bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C, packed)]
    struct WaveFormatExtensible {
        format: WaveFormatEx,
        samples: u16,
        dw_channel_mask: u32,
        sub_format: Guid,
    }

    const COINIT_MULTITHREADED: u32 = 0x0;
    const CLSCTX_ALL: u32 = 0x17;
    const E_RENDER: u32 = 0;
    const E_CONSOLE: u32 = 0;
    const AUDCLNT_SHAREMODE_SHARED: u32 = 0;
    const AUDCLNT_STREAMFLAGS_LOOPBACK: u32 = 0x0002_0000;
    const AUDCLNT_BUFFERFLAGS_SILENT: u32 = 0x2;
    const AUDCLNT_E_DEVICE_INVALIDATED: i32 = 0x8889_0004_u32 as i32;

    const CLSID_MM_DEVICE_ENUMERATOR: Guid = Guid {
        data1: 0xBCDE_0395,
        data2: 0xE52F,
        data3: 0x467C,
        data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
    };
    const IID_IMM_DEVICE_ENUMERATOR: Guid = Guid {
        data1: 0xA956_64D2,
        data2: 0x9614,
        data3: 0x4F35,
        data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
    };
    const IID_IAUDIO_CLIENT: Guid = Guid {
        data1: 0x1CB9_AD4C,
        data2: 0xDBFA,
        data3: 0x4C32,
        data4: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
    };
    const IID_IAUDIO_CAPTURE_CLIENT: Guid = Guid {
        data1: 0xC8AD_BD64,
        data2: 0xE71E,
        data3: 0x48A0,
        data4: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17],
    };

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_coinit: u32) -> i32;
        fn CoCreateInstance(
            rclsid: *const Guid,
            p_unk_outer: *mut c_void,
            dw_cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
        fn CoTaskMemFree(pv: *mut c_void);
    }

    #[inline]
    unsafe fn vtbl_slot(obj: *mut c_void, idx: usize) -> *const c_void {
        let vtbl = *(obj as *const *const *const c_void);
        *vtbl.add(idx)
    }

    unsafe fn com_release(obj: *mut c_void) {
        if obj.is_null() {
            return;
        }
        let release: extern "system" fn(*mut c_void) -> u32 =
            std::mem::transmute(vtbl_slot(obj, 2));
        release(obj);
    }

    struct CaptureSession {
        enumerator: *mut c_void,
        device: *mut c_void,
        audio_client: *mut c_void,
        capture_client: *mut c_void,
        sample_rate: u32,
        channels: usize,
        bits_per_sample: usize,
        is_float: bool,
    }

    impl Drop for CaptureSession {
        fn drop(&mut self) {
            unsafe {
                if !self.audio_client.is_null() {
                    let stop: extern "system" fn(*mut c_void) -> i32 =
                        std::mem::transmute(vtbl_slot(self.audio_client, 11));
                    let _ = stop(self.audio_client);
                }
                com_release(self.capture_client);
                com_release(self.audio_client);
                com_release(self.device);
                com_release(self.enumerator);
            }
        }
    }

    impl CaptureSession {
        unsafe fn open() -> Result<Self, i32> {
            let mut enumerator: *mut c_void = ptr::null_mut();
            let hr = CoCreateInstance(
                &CLSID_MM_DEVICE_ENUMERATOR,
                ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IMM_DEVICE_ENUMERATOR,
                &mut enumerator,
            );
            if hr < 0 || enumerator.is_null() {
                return Err(hr);
            }

            let mut device: *mut c_void = ptr::null_mut();
            let get_default: extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32 =
                std::mem::transmute(vtbl_slot(enumerator, 4));
            let hr = get_default(enumerator, E_RENDER, E_CONSOLE, &mut device);
            if hr < 0 || device.is_null() {
                com_release(enumerator);
                return Err(hr);
            }

            let mut audio_client: *mut c_void = ptr::null_mut();
            let activate: extern "system" fn(
                *mut c_void,
                *const Guid,
                u32,
                *mut c_void,
                *mut *mut c_void,
            ) -> i32 = std::mem::transmute(vtbl_slot(device, 3));
            let hr = activate(
                device,
                &IID_IAUDIO_CLIENT,
                CLSCTX_ALL,
                ptr::null_mut(),
                &mut audio_client,
            );
            if hr < 0 || audio_client.is_null() {
                com_release(device);
                com_release(enumerator);
                return Err(hr);
            }

            let mut mix_fmt_ptr: *mut WaveFormatEx = ptr::null_mut();
            let get_mix: extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32 =
                std::mem::transmute(vtbl_slot(audio_client, 8));
            let hr = get_mix(audio_client, &mut mix_fmt_ptr);
            if hr < 0 || mix_fmt_ptr.is_null() {
                com_release(audio_client);
                com_release(device);
                com_release(enumerator);
                return Err(hr);
            }

            let wfx = ptr::read_unaligned(mix_fmt_ptr);
            let tag = wfx.w_format_tag;
            let sample_rate = wfx.n_samples_per_sec;
            let channels = wfx.n_channels as usize;
            let bits_per_sample = wfx.w_bits_per_sample as usize;
            let is_float = if tag == 3 {
                true
            } else if tag == 0xFFFE && wfx.cb_size >= 22 {
                let ext = ptr::read_unaligned(mix_fmt_ptr as *const WaveFormatExtensible);
                ext.sub_format.data1 == 3
            } else {
                false
            };

            let initialize: extern "system" fn(
                *mut c_void,
                u32,
                u32,
                i64,
                i64,
                *const WaveFormatEx,
                *const Guid,
            ) -> i32 = std::mem::transmute(vtbl_slot(audio_client, 3));
            // 20 ms shared loopback buffer (200_000 x 100ns units)
            let hr = initialize(
                audio_client,
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                200_000,
                0,
                mix_fmt_ptr,
                ptr::null(),
            );
            CoTaskMemFree(mix_fmt_ptr as *mut c_void);
            if hr < 0 {
                com_release(audio_client);
                com_release(device);
                com_release(enumerator);
                return Err(hr);
            }

            let mut capture_client: *mut c_void = ptr::null_mut();
            let get_service: extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32 =
                std::mem::transmute(vtbl_slot(audio_client, 14));
            let hr = get_service(audio_client, &IID_IAUDIO_CAPTURE_CLIENT, &mut capture_client);
            if hr < 0 || capture_client.is_null() {
                com_release(audio_client);
                com_release(device);
                com_release(enumerator);
                return Err(hr);
            }

            let start: extern "system" fn(*mut c_void) -> i32 =
                std::mem::transmute(vtbl_slot(audio_client, 10));
            let hr = start(audio_client);
            if hr < 0 {
                com_release(capture_client);
                com_release(audio_client);
                com_release(device);
                com_release(enumerator);
                return Err(hr);
            }

            Ok(Self {
                enumerator,
                device,
                audio_client,
                capture_client,
                sample_rate,
                channels,
                bits_per_sample,
                is_float,
            })
        }

        unsafe fn drain_into(&self, ring: &mut [f32; FFT_SIZE], scratch: &mut Vec<f32>) -> Result<bool, i32> {
            let get_next_pkt: extern "system" fn(*mut c_void, *mut u32) -> i32 =
                std::mem::transmute(vtbl_slot(self.capture_client, 5));
            let get_buf: extern "system" fn(
                *mut c_void,
                *mut *mut u8,
                *mut u32,
                *mut u32,
                *mut u64,
                *mut u64,
            ) -> i32 = std::mem::transmute(vtbl_slot(self.capture_client, 3));
            let release_buf: extern "system" fn(*mut c_void, u32) -> i32 =
                std::mem::transmute(vtbl_slot(self.capture_client, 4));

            let mut got_audio = false;
            loop {
                let mut pkt_frames: u32 = 0;
                let hr = get_next_pkt(self.capture_client, &mut pkt_frames);
                if hr < 0 {
                    return Err(hr);
                }
                if pkt_frames == 0 {
                    break;
                }

                let mut data_ptr: *mut u8 = ptr::null_mut();
                let mut num_frames: u32 = 0;
                let mut flags: u32 = 0;
                let hr = get_buf(
                    self.capture_client,
                    &mut data_ptr,
                    &mut num_frames,
                    &mut flags,
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
                if hr < 0 {
                    return Err(hr);
                }

                let frames = num_frames as usize;
                if frames > 0 {
                    if (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data_ptr.is_null() {
                        let shift = frames.min(FFT_SIZE);
                        if shift < FFT_SIZE {
                            ring.copy_within(shift..FFT_SIZE, 0);
                        }
                        for x in &mut ring[FFT_SIZE - shift..] {
                            *x = 0.0;
                        }
                    } else {
                        let bytes_per_sample = (self.bits_per_sample / 8).max(1);
                        let byte_len = frames * self.channels * bytes_per_sample;
                        let raw = std::slice::from_raw_parts(data_ptr, byte_len);
                        decode_frames_to_mono(
                            raw,
                            frames,
                            self.channels,
                            self.bits_per_sample,
                            self.is_float,
                            scratch,
                        );
                        if !scratch.is_empty() {
                            got_audio = true;
                            let n = scratch.len();
                            if n >= FFT_SIZE {
                                ring.copy_from_slice(&scratch[n - FFT_SIZE..]);
                            } else {
                                ring.copy_within(n..FFT_SIZE, 0);
                                ring[FFT_SIZE - n..].copy_from_slice(scratch);
                            }
                        }
                    }
                }

                let hr_rel = release_buf(self.capture_client, num_frames);
                if hr_rel < 0 {
                    return Err(hr_rel);
                }
            }
            Ok(got_audio)
        }
    }

    struct TelemetryService {
        latest: Arc<Mutex<AudioTelemetry>>,
        last_poll_ms: Arc<AtomicU64>,
        wake_active: Arc<AtomicBool>,
        start_epoch: Instant,
    }

    static SERVICE: OnceLock<TelemetryService> = OnceLock::new();

    fn get_service() -> &'static TelemetryService {
        SERVICE.get_or_init(|| {
            let start_epoch = Instant::now();
            let latest = Arc::new(Mutex::new(AudioTelemetry::inactive(true)));
            let last_poll_ms = Arc::new(AtomicU64::new(0));
            let wake_active = Arc::new(AtomicBool::new(false));

            let latest_bg = Arc::clone(&latest);
            let poll_bg = Arc::clone(&last_poll_ms);
            let active_bg = Arc::clone(&wake_active);
            let epoch_bg = start_epoch;

            std::thread::Builder::new()
                .name("am-wasapi-loopback".to_string())
                .spawn(move || unsafe {
                    let _co_hr = CoInitializeEx(ptr::null_mut(), COINIT_MULTITHREADED);
                    let mut ring = [0.0f32; FFT_SIZE];
                    let mut scratch = Vec::<f32>::with_capacity(2048);
                    let mut analyzer = BeatFftAnalyzer::new();
                    let mut session: Option<CaptureSession> = None;
                    let mut last_tick = Instant::now();
                    let mut silent_ticks = 0u32;

                    loop {
                        let now_ms = epoch_bg.elapsed().as_millis() as u64;
                        let polled_recently =
                            active_bg.load(Ordering::Relaxed)
                                && now_ms.saturating_sub(poll_bg.load(Ordering::Relaxed)) < 2500;

                        if !polled_recently {
                            if session.take().is_some() {
                                ring.fill(0.0);
                                if let Ok(mut guard) = latest_bg.lock() {
                                    *guard = AudioTelemetry::inactive(true);
                                }
                            }
                            std::thread::sleep(Duration::from_millis(60));
                            last_tick = Instant::now();
                            continue;
                        }

                        if session.is_none() {
                            match CaptureSession::open() {
                                Ok(s) => {
                                    session = Some(s);
                                    silent_ticks = 0;
                                }
                                Err(_) => {
                                    std::thread::sleep(Duration::from_millis(250));
                                    continue;
                                }
                            }
                        }

                        let dt = last_tick.elapsed().as_secs_f32().clamp(0.004, 0.08);
                        last_tick = Instant::now();

                        if let Some(ref s) = session {
                            match s.drain_into(&mut ring, &mut scratch) {
                                Ok(got_audio) => {
                                    if got_audio {
                                        silent_ticks = 0;
                                    } else {
                                        silent_ticks = silent_ticks.saturating_add(1);
                                        // Decay buffer smoothly to zero if no WASAPI packets arrive (endpoint silent)
                                        if silent_ticks > 4 {
                                            for x in &mut ring {
                                                *x *= 0.8;
                                            }
                                        }
                                    }
                                    let frame = analyzer.analyze(&ring, s.sample_rate, dt);
                                    if let Ok(mut guard) = latest_bg.lock() {
                                        *guard = frame;
                                    }
                                }
                                Err(hr) => {
                                    session = None;
                                    if hr == AUDCLNT_E_DEVICE_INVALIDATED {
                                        std::thread::sleep(Duration::from_millis(60));
                                    } else {
                                        std::thread::sleep(Duration::from_millis(160));
                                    }
                                    continue;
                                }
                            }
                        }

                        std::thread::sleep(Duration::from_millis(9));
                    }
                })
                .ok();

            TelemetryService {
                latest,
                last_poll_ms,
                wake_active,
                start_epoch,
            }
        })
    }

    pub fn poll() -> AudioTelemetry {
        let svc = get_service();
        let now_ms = svc.start_epoch.elapsed().as_millis() as u64;
        svc.last_poll_ms.store(now_ms, Ordering::Relaxed);
        svc.wake_active.store(true, Ordering::Relaxed);
        svc.latest
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| AudioTelemetry::inactive(true))
    }
}

pub fn poll_audio_telemetry() -> AudioTelemetry {
    #[cfg(target_os = "windows")]
    {
        win_wasapi::poll()
    }
    #[cfg(not(target_os = "windows"))]
    {
        AudioTelemetry::inactive(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fft_detects_60hz_kick_vs_5000hz_hat() {
        let sr = 48_000u32;
        let mut analyzer = BeatFftAnalyzer::new();

        // Pure 60 Hz kick sine wave
        let mut low_buf = [0.0f32; FFT_SIZE];
        for (i, s) in low_buf.iter_mut().enumerate() {
            *s = 0.75 * (2.0 * PI * 60.0 * i as f32 / sr as f32).sin();
        }
        let mut low_out = analyzer.analyze(&low_buf, sr, 0.016);
        for _ in 0..4 {
            low_out = analyzer.analyze(&low_buf, sr, 0.016);
        }
        assert!(low_out.active_signal);
        assert!(low_out.bass > 0.35, "expected high bass for 60Hz, got {}", low_out.bass);
        assert!(low_out.bass > low_out.high * 3.0);

        // Reset analyzer and feed 5000 Hz hi-hat sine wave
        let mut high_analyzer = BeatFftAnalyzer::new();
        let mut high_buf = [0.0f32; FFT_SIZE];
        for (i, s) in high_buf.iter_mut().enumerate() {
            *s = 0.65 * (2.0 * PI * 5000.0 * i as f32 / sr as f32).sin();
        }
        let mut high_out = high_analyzer.analyze(&high_buf, sr, 0.016);
        for _ in 0..4 {
            high_out = high_analyzer.analyze(&high_buf, sr, 0.016);
        }
        assert!(high_out.high > 0.35, "expected high band energy for 5kHz, got {}", high_out.high);
        assert!(high_out.high > high_out.bass * 3.0);
    }

    #[test]
    fn beat_detector_locks_on_120bpm_kick_pulses() {
        let sr = 48_000u32;
        let mut analyzer = BeatFftAnalyzer::new();
        let silence = [0.004f32; FFT_SIZE];
        let mut kick = [0.0f32; FFT_SIZE];
        for (i, s) in kick.iter_mut().enumerate() {
            *s = 0.85 * (2.0 * PI * 65.0 * i as f32 / sr as f32).sin();
        }

        // Simulate ~2.0 seconds at 60 fps (120 frames, beat every 30 frames = 120 BPM)
        let mut detected_frames = Vec::new();
        for frame in 0..120usize {
            let is_kick_frame = frame % 30 == 15 || frame % 30 == 16;
            let buf = if is_kick_frame { &kick } else { &silence };
            let out = analyzer.analyze(buf, sr, 1.0 / 60.0);
            if out.is_beat {
                detected_frames.push(frame);
            }
        }
        assert_eq!(
            detected_frames,
            vec![15, 45, 75, 105],
            "expected beats cleanly locked to frames 15, 45, 75, 105; got {:?}",
            detected_frames
        );
    }

    #[test]
    fn decode_frames_downmixes_pcm16_and_f32() {
        let mut out = Vec::new();
        // 2 stereo f32 frames: [0.5, -0.5] -> 0.0, [0.4, 0.6] -> 0.5
        let mut raw_f32 = Vec::new();
        for v in [0.5f32, -0.5f32, 0.4f32, 0.6f32] {
            raw_f32.extend_from_slice(&v.to_le_bytes());
        }
        decode_frames_to_mono(&raw_f32, 2, 2, 32, true, &mut out);
        assert_eq!(out.len(), 2);
        assert!(out[0].abs() < 1e-5);
        assert!((out[1] - 0.5).abs() < 1e-5);

        // 1 stereo pcm16 frame: [16384 (~0.5), 16384 (~0.5)] -> ~0.5
        let mut raw_i16 = Vec::new();
        for v in [16384i16, 16384i16] {
            raw_i16.extend_from_slice(&v.to_le_bytes());
        }
        decode_frames_to_mono(&raw_i16, 1, 2, 16, false, &mut out);
        assert_eq!(out.len(), 1);
        assert!((out[0] - 0.5).abs() < 1e-3);
    }
}
