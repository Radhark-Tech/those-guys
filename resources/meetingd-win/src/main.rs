//! meetingd for Windows: `record` and `mics` as resources/meetingd/main.swift has them (its header is the protocol), with
//! what this PC plays (the default output's loopback, "them") and a mic ("me") transcribed on device by whisper.cpp.
//! The model is downloaded once into $TG_WHISPER_MODEL (the app picks the path). Audio is never written to disk.
//! Differences from the Mac: final segs only (no partials), no telling the language by itself, no echo cancellation.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

const RATE: u32 = 16_000;
// whisper "small", multilingual, 5-bit: Portuguese and English at a few times real time on a laptop CPU
const MODEL_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin";
const MODEL_SIZE: u64 = 190_085_487;
const LANGS: [&str; 2] = ["pt-BR", "en-US"];

fn emit(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}
fn fail(text: impl std::fmt::Display) -> ! {
    emit(json!({ "t": "error", "text": text.to_string() }));
    std::process::exit(1)
}
fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// One utterance: when it was first heard (epoch ms) and its 16 kHz mono audio.
type Utterance = (u64, Vec<f32>);

const FRAME: usize = 480; // 30 ms
const PRE: usize = 10 * FRAME; // kept before speech starts, so its first syllable isn't cut
const QUIET: usize = 20; // frames of quiet (600 ms) that end an utterance
const LONGEST: usize = 15 * RATE as usize;
const MERGED: usize = 28 * RATE as usize; // under whisper's 30 s window

/// Cuts one source's 16 kHz audio into utterances by loudness against its noise floor.
struct Chunker {
    frame: Vec<f32>,
    buf: Vec<f32>,
    began: u64,
    voiced: usize, // loud frames in the utterance (0: none started)
    quiet: usize,
    floor: f32,
    last: Instant,
}

impl Chunker {
    fn new() -> Self {
        Chunker {
            frame: Vec::with_capacity(FRAME),
            buf: vec![],
            began: 0,
            voiced: 0,
            quiet: 0,
            floor: 0.01,
            last: Instant::now(),
        }
    }

    /// `at`: epoch ms at the end of `x`. Returns the utterances it finished.
    fn push(&mut self, x: &[f32], at: u64) -> Vec<Utterance> {
        self.last = Instant::now();
        let mut done = vec![];
        for &s in x {
            self.frame.push(s);
            if self.frame.len() < FRAME {
                continue;
            }
            let rms = (self.frame.iter().map(|v| v * v).sum::<f32>() / FRAME as f32).sqrt();
            // ponytail: energy gate, the floor drops to quiet at once and creeps up to steady noise; Silero VAD if it lets noise through
            self.floor = if rms < self.floor {
                rms
            } else {
                self.floor + (rms - self.floor) * 0.002
            };
            let loud = rms > (self.floor * 3.0).max(0.004);
            if self.voiced == 0 && !loud {
                self.buf.extend_from_slice(&self.frame);
                if self.buf.len() > PRE {
                    self.buf.drain(..self.buf.len() - PRE);
                }
            } else {
                if self.voiced == 0 {
                    self.began = at.saturating_sub(self.buf.len() as u64 * 1000 / RATE as u64);
                }
                self.buf.extend_from_slice(&self.frame);
                if loud {
                    self.voiced += 1;
                    self.quiet = 0;
                } else {
                    self.quiet += 1;
                }
                if self.quiet >= QUIET || self.buf.len() >= LONGEST {
                    done.extend(self.cut());
                }
            }
            self.frame.clear();
        }
        done
    }

    /// Ends the utterance under way; nothing if it was only a click (under ~240 ms loud).
    fn cut(&mut self) -> Option<Utterance> {
        let (voiced, buf) = (self.voiced, std::mem::take(&mut self.buf));
        self.voiced = 0;
        self.quiet = 0;
        (voiced >= 8).then_some((self.began, buf))
    }
}

/// Down-mixes to mono and brings any rate to 16 kHz (averaging what falls in each output sample).
struct Down {
    ch: usize,
    rate: u32,
    i: usize,
    sum: f32,
    acc: f32,
    n: u32,
    phase: u32,
}

impl Down {
    fn feed(&mut self, x: impl Iterator<Item = f32>, out: &mut Vec<f32>) {
        for s in x {
            self.sum += s;
            self.i += 1;
            if self.i < self.ch {
                continue;
            }
            self.acc += self.sum / self.ch as f32;
            self.n += 1;
            (self.sum, self.i) = (0.0, 0);
            self.phase += RATE;
            if self.phase >= self.rate {
                while self.phase >= self.rate {
                    out.push(self.acc / self.n as f32);
                    self.phase -= self.rate;
                }
                (self.acc, self.n) = (0.0, 0);
            }
        }
    }
}

/// What a source's audio thread shares with the main one.
struct Ear {
    chunker: Chunker,
    peak: f32,
}

/// One device being listened to; dropping it closes the device.
struct Source {
    _stream: cpal::Stream,
    ear: Arc<Mutex<Ear>>,
    who: &'static str,
}

impl Source {
    fn open(
        dev: &cpal::Device,
        loopback: bool,
        who: &'static str,
        tx: Sender<(&'static str, Utterance)>,
        paused: Arc<AtomicBool>,
    ) -> Result<Source, cpal::Error> {
        let cfg = if loopback {
            dev.default_output_config()?
        } else {
            dev.default_input_config()?
        };
        let ear = Arc::new(Mutex::new(Ear {
            chunker: Chunker::new(),
            peak: 0.0,
        }));
        let down = Down {
            ch: cfg.channels().max(1) as usize,
            rate: cfg.sample_rate(),
            i: 0,
            sum: 0.0,
            acc: 0.0,
            n: 0,
            phase: 0,
        };
        let stream = match cfg.sample_format() {
            cpal::SampleFormat::F32 => listen::<f32>(dev, cfg.config(), down, ear.clone(), who, tx, paused),
            cpal::SampleFormat::I16 => listen::<i16>(dev, cfg.config(), down, ear.clone(), who, tx, paused),
            cpal::SampleFormat::I32 => listen::<i32>(dev, cfg.config(), down, ear.clone(), who, tx, paused),
            cpal::SampleFormat::U16 => listen::<u16>(dev, cfg.config(), down, ear.clone(), who, tx, paused),
            f => {
                return Err(cpal::Error::with_message(
                    cpal::ErrorKind::UnsupportedConfig,
                    format!("audio format {f}"),
                ))
            }
        }?;
        stream.play()?;
        Ok(Source { _stream: stream, ear, who })
    }

    /// The loudest sample since the last call.
    fn peak(&self) -> f32 {
        std::mem::take(&mut self.ear.lock().unwrap().peak)
    }

    /// Sends the utterance under way, if any (`idle`: only when the device went quiet, as a loopback does when nothing plays).
    fn flush(&self, tx: &Sender<(&'static str, Utterance)>, idle: bool) {
        let mut e = self.ear.lock().unwrap();
        if (!idle || e.chunker.last.elapsed() > Duration::from_millis(800)) && e.chunker.voiced > 0 {
            if let Some(u) = e.chunker.cut() {
                let _ = tx.send((self.who, u));
            }
        }
    }
}

fn listen<T: cpal::SizedSample>(
    dev: &cpal::Device,
    cfg: cpal::StreamConfig,
    mut down: Down,
    ear: Arc<Mutex<Ear>>,
    who: &'static str,
    tx: Sender<(&'static str, Utterance)>,
    paused: Arc<AtomicBool>,
) -> Result<cpal::Stream, cpal::Error>
where
    f32: cpal::FromSample<T>,
{
    let mut mono = vec![];
    dev.build_input_stream::<T, _, _>(
        cfg,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            if paused.load(Relaxed) {
                return;
            }
            mono.clear();
            down.feed(data.iter().map(|s| <f32 as cpal::FromSample<T>>::from_sample_(*s)), &mut mono);
            let mut e = ear.lock().unwrap();
            e.peak = mono.iter().fold(e.peak, |p, s| p.max(s.abs()));
            for u in e.chunker.push(&mono, now_ms()) {
                let _ = tx.send((who, u));
            }
        },
        move |err| eprintln!("{who}: {err}"),
        None,
    )
}

/// The mic with this uid (a cpal device id), else the system default.
fn mic(host: &cpal::Host, uid: Option<&str>) -> Option<cpal::Device> {
    uid.and_then(|u| u.parse().ok())
        .and_then(|id| host.device_by_id(&id))
        .or_else(|| host.default_input_device())
}

fn uid(d: &cpal::Device) -> Option<String> {
    d.id().ok().map(|i| i.to_string())
}

fn mics() {
    let host = cpal::default_host();
    let list: Vec<Value> = host
        .input_devices()
        .map(|ds| ds.filter_map(|d| Some(json!({ "uid": uid(&d)?, "name": d.to_string() }))).collect())
        .unwrap_or_default();
    emit(json!({ "t": "mics", "default": host.default_input_device().as_ref().and_then(uid), "list": list }));
}

/// Downloads the model if it isn't there yet (with curl.exe, part of Windows); "stop" meanwhile ends the run.
fn ensure_model(path: &str, cmds: &Receiver<String>) {
    if std::fs::metadata(path).is_ok_and(|m| m.len() == MODEL_SIZE) {
        return;
    }
    emit(json!({ "t": "status", "s": "installing" }));
    let part = format!("{path}.part");
    if let Some(dir) = std::path::Path::new(path).parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let mut curl = Command::new("curl")
        .args(["-fsSL", "--retry", "3", "-o", &part, MODEL_URL])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .unwrap_or_else(|e| fail(format!("Couldn't download the speech model: {e}")));
    let ok = loop {
        match cmds.recv_timeout(Duration::from_millis(200)) {
            Ok(c) if c.trim() != "stop" => continue,
            Err(RecvTimeoutError::Timeout) => {}
            _ => {
                let _ = curl.kill();
                let _ = std::fs::remove_file(&part);
                emit(json!({ "t": "status", "s": "stopped" }));
                std::process::exit(0)
            }
        }
        if let Ok(Some(s)) = curl.try_wait() {
            break s.success();
        }
    };
    if !ok || !std::fs::metadata(&part).is_ok_and(|m| m.len() == MODEL_SIZE) || std::fs::rename(&part, path).is_err() {
        let _ = std::fs::remove_file(&part);
        fail("Couldn't download the speech model. Check the internet connection and try again.");
    }
}

/// Transcribes utterances in order as they come, until every sender is gone.
fn transcribe(ctx: WhisperContext, rx: Receiver<(&'static str, Utterance)>, lang: Arc<Mutex<String>>) {
    let mut state = ctx
        .create_state()
        .unwrap_or_else(|e| fail(format!("Couldn't start the speech model: {e}")));
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get().min(8)) as i32;
    let mut next = None;
    while let Some((who, (began, mut pcm))) = next.take().or_else(|| rx.recv().ok()) {
        // whisper encodes 30 s whatever it's given: behind, the same speaker's queued utterances go in one call to catch up
        while let Ok((w, (b, more))) = rx.try_recv() {
            if w != who || pcm.len() + more.len() > MERGED {
                next = Some((w, (b, more)));
                break;
            }
            pcm.extend(std::iter::repeat(0.0).take(RATE as usize / 4));
            pcm.extend(more);
        }
        pcm.resize(pcm.len().max(RATE as usize * 11 / 10), 0.0); // whisper skips anything under a second
        let code = lang.lock().unwrap()[..2].to_string();
        let mut p = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        p.set_language(Some(&code));
        p.set_n_threads(threads);
        p.set_no_context(true);
        p.set_suppress_blank(true);
        p.set_print_special(false);
        p.set_print_progress(false);
        p.set_print_realtime(false);
        p.set_print_timestamps(false);
        if let Err(e) = state.full(p, &pcm) {
            eprintln!("whisper: {e}");
            continue;
        }
        let text = state
            .as_iter()
            .filter(|s| s.no_speech_probability() < 0.6)
            .filter_map(|s| s.to_str_lossy().ok().map(|t| t.trim().to_string()))
            .filter(|t| !t.is_empty() && !t.starts_with(['[', '(', '*'])) // [Música], (risos): sounds, not words
            .collect::<Vec<_>>()
            .join(" ");
        if !text.is_empty() {
            emit(json!({ "t": "seg", "who": who, "text": text, "final": true, "began": began }));
        }
    }
}

fn record(lang: String, mic_uid: Option<String>) {
    if !LANGS.contains(&lang.as_str()) {
        fail(format!("Unknown language {lang}."));
    }
    let (cmd_tx, cmds) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if cmd_tx.send(line).is_err() {
                break;
            }
        }
    }); // EOF drops cmd_tx: the same as "stop"
    let model = std::env::var("TG_WHISPER_MODEL").unwrap_or_else(|_| fail("No path for the speech model (TG_WHISPER_MODEL)."));
    ensure_model(&model, &cmds);
    whisper_rs::install_logging_hooks(); // whisper.cpp's chatter stays out of stderr
    let ctx = WhisperContext::new_with_params(&model, WhisperContextParameters::default()).unwrap_or_else(|e| {
        let _ = std::fs::remove_file(&model); // downloaded again next time
        fail(format!("Couldn't load the speech model ({e}). It downloads again next time."))
    });

    let (tx, rx) = mpsc::channel();
    let lang = Arc::new(Mutex::new(lang));
    let worker = {
        let lang = lang.clone();
        std::thread::spawn(move || transcribe(ctx, rx, lang))
    };
    let paused = Arc::new(AtomicBool::new(false));
    let host = cpal::default_host();
    let out = host
        .default_output_device()
        .unwrap_or_else(|| fail("No speakers or headphones to listen to."));
    let them = Source::open(&out, true, "them", tx.clone(), paused.clone())
        .unwrap_or_else(|e| fail(format!("Couldn't listen to what this PC plays: {e}")));
    let open_mic = {
        let (tx, paused) = (tx.clone(), paused.clone());
        move |uid: Option<&str>| {
            let dev = mic(&host, uid).ok_or_else(|| "No microphone.".to_string())?;
            Source::open(&dev, false, "me", tx.clone(), paused.clone()).map_err(|e| format!("Couldn't open the microphone: {e}"))
        }
    };
    let mut me = open_mic(mic_uid.as_deref()).unwrap_or_else(|e| fail(e));
    emit(json!({ "t": "status", "s": "recording" }));

    let mut tick = Instant::now();
    loop {
        match cmds.recv_timeout(Duration::from_millis(250)) {
            Ok(line) => match line.trim().split_once(' ').unwrap_or((line.trim(), "")) {
                ("stop", _) => break,
                ("pause", _) => {
                    paused.store(true, Relaxed);
                    them.flush(&tx, false);
                    me.flush(&tx, false);
                    emit(json!({ "t": "status", "s": "paused" }));
                }
                ("resume", _) => {
                    paused.store(false, Relaxed);
                    emit(json!({ "t": "status", "s": "recording" }));
                }
                ("lang", l) if LANGS.contains(&l) => {
                    *lang.lock().unwrap() = l.to_string();
                    emit(json!({ "t": "lang", "lang": l }));
                }
                ("mic", uid) => {
                    me.flush(&tx, false);
                    match open_mic(Some(uid).filter(|u| *u != "default")) {
                        Ok(m) => me = m,
                        Err(e) => emit(json!({ "t": "warn", "text": e })),
                    }
                }
                _ => {}
            },
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        if tick.elapsed() >= Duration::from_millis(250) {
            tick = Instant::now();
            emit(json!({ "t": "level", "me": me.peak(), "them": them.peak() }));
            them.flush(&tx, true);
            me.flush(&tx, true);
        }
    }
    paused.store(true, Relaxed);
    them.flush(&tx, false);
    me.flush(&tx, false);
    drop((them, me, tx, open_mic)); // every sender gone: the worker finishes what's queued, then returns
    let _ = worker.join();
    emit(json!({ "t": "status", "s": "stopped" }));
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("mics") => mics(),
        Some("record") => record(args.get(1).cloned().unwrap_or_default(), args.get(2).cloned()),
        _ => fail("usage: meetingd record <pt-BR|en-US> [mic-uid] | meetingd mics"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_speech_at_a_pause_and_skips_clicks() {
        let mut c = Chunker::new();
        let tone = |n: usize| (0..n).map(|i| (i as f32 * 0.3).sin() * 0.2).collect::<Vec<_>>();
        let quiet = vec![0.0f32; RATE as usize];
        assert!(c.push(&quiet, 1_000).is_empty());
        assert!(c.push(&tone(RATE as usize), 2_000).is_empty()); // still talking
        let done = c.push(&quiet, 3_000);
        assert_eq!(done.len(), 1);
        let (began, pcm) = &done[0];
        assert_eq!(*began, 2_000 - PRE as u64 * 1000 / RATE as u64); // the pre-roll before it counts
        assert!(pcm.len() >= RATE as usize);
        assert!(c.push(&tone(FRAME * 3), 3_100).is_empty() && c.push(&quiet, 4_000).is_empty()); // a click
        assert_eq!(c.push(&tone(LONGEST + FRAME), 20_000).len(), 1); // 15 s straight ends one too
    }

    #[test]
    fn brings_48k_stereo_to_16k_mono() {
        let mut d = Down {
            ch: 2,
            rate: 48_000,
            i: 0,
            sum: 0.0,
            acc: 0.0,
            n: 0,
            phase: 0,
        };
        let mut out = vec![];
        d.feed(std::iter::repeat([0.5f32, -0.1]).take(4800).flatten(), &mut out);
        assert_eq!(out.len(), 1600);
        assert!(out.iter().all(|s| (s - 0.2).abs() < 1e-6));
    }
}
