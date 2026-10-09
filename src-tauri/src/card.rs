//! The picture "Send to Slack" posts for a meeting: its name on the app's colors, the brand's five colors above it and
//! the meeting's line below. Drawn here (a gradient and three pieces of text) rather than in a hidden webview, which
//! cannot be photographed the same way on every OS.

use fontdue::{Font, FontSettings};
use image::{Rgba, RgbaImage};
use std::{fs, io::Cursor};

const W: u32 = 1200;
const H: u32 = 500;
const BRAND: [[u8; 3]; 5] = [[0xFF, 0x7A, 0x45], [0xFF, 0xC5, 0x3D], [0x2E, 0xE6, 0xC8], [0x4F, 0x86, 0xFF], [0xE8, 0x79, 0xF9]];

/// The first of `candidates` that is a font file we can read.
fn font(candidates: &[&str]) -> Result<Font, String> {
    for path in candidates {
        let Ok(bytes) = fs::read(path) else { continue };
        if let Ok(font) = Font::from_bytes(bytes, FontSettings { collection_index: 0, ..FontSettings::default() }) {
            return Ok(font);
        }
    }
    Err("nenhuma fonte do sistema encontrada para desenhar o cartão".into())
}

fn fonts() -> Result<(Font, Font, Font), String> {
    let bold = font(&["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "C:\\Windows\\Fonts\\arialbd.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"])?;
    let regular = font(&["/System/Library/Fonts/Supplemental/Arial.ttf", "C:\\Windows\\Fonts\\arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"])?;
    let mono = font(&["/System/Library/Fonts/Menlo.ttc", "C:\\Windows\\Fonts\\consolab.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"])?;
    Ok((bold, regular, mono))
}

fn width(font: &Font, text: &str, px: f32) -> f32 {
    text.chars().map(|c| font.metrics(c, px).advance_width).sum()
}

/// `text` drawn with its baseline at `baseline`, starting at `x`; returns where it ended.
fn draw(img: &mut RgbaImage, font: &Font, text: &str, px: f32, x: f32, baseline: f32, color: [u8; 3]) -> f32 {
    let mut pen = x;
    for c in text.chars() {
        let (metrics, coverage) = font.rasterize(c, px);
        let (left, top) = ((pen + metrics.xmin as f32).round() as i32, (baseline - metrics.height as f32 - metrics.ymin as f32).round() as i32);
        for row in 0..metrics.height {
            for col in 0..metrics.width {
                let alpha = coverage[row * metrics.width + col] as f32 / 255.0;
                if alpha == 0.0 {
                    continue;
                }
                let (px_x, px_y) = (left + col as i32, top + row as i32);
                if px_x < 0 || px_y < 0 || px_x >= W as i32 || px_y >= H as i32 {
                    continue;
                }
                let below = img.get_pixel(px_x as u32, px_y as u32).0;
                let mix = |a: u8, b: u8| (a as f32 * (1.0 - alpha) + b as f32 * alpha).round() as u8;
                img.put_pixel(px_x as u32, px_y as u32, Rgba([mix(below[0], color[0]), mix(below[1], color[1]), mix(below[2], color[2]), 255]));
            }
        }
        pen += metrics.advance_width;
    }
    pen
}

/// Word-wraps `text` to `max` pixels in at most `lines` lines, the last ending in … when there is more.
fn wrap(font: &Font, text: &str, px: f32, max: f32, lines: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut line = String::new();
    for word in text.split_whitespace() {
        let candidate = if line.is_empty() { word.to_string() } else { format!("{line} {word}") };
        if width(font, &candidate, px) <= max || line.is_empty() {
            line = candidate;
        } else {
            out.push(std::mem::take(&mut line));
            line = word.to_string();
        }
    }
    if !line.is_empty() {
        out.push(line);
    }
    if out.len() > lines {
        out.truncate(lines);
        let last = out.last_mut().unwrap();
        while width(font, &format!("{last}…"), px) > max && last.pop().is_some() {}
        last.push('…');
    }
    out
}

pub fn render(title: &str, meta: &str) -> Result<Vec<u8>, String> {
    let (bold, regular, mono) = fonts()?;
    // 135° gradient from #1d1e2b to #272a52
    let mut img = RgbaImage::new(W, H);
    for y in 0..H {
        for x in 0..W {
            let t = (x as f32 / W as f32 + y as f32 / H as f32) / 2.0;
            let mix = |a: u8, b: u8| (a as f32 + (b as f32 - a as f32) * t).round() as u8;
            img.put_pixel(x, y, Rgba([mix(0x1d, 0x27), mix(0x1e, 0x2a), mix(0x2b, 0x52), 255]));
        }
    }
    let (pad_x, pad_y) = (64.0, 56.0);
    // the brand: "those" in five colors, " guys" in the card's ink
    let mut pen = pad_x;
    for (i, c) in "those".chars().enumerate() {
        pen = draw(&mut img, &mono, &c.to_string(), 34.0, pen, pad_y + 28.0, BRAND[i]);
    }
    draw(&mut img, &mono, " guys", 34.0, pen, pad_y + 28.0, [0xF2, 0xF1, 0xFA]);
    // the title, up to three lines, centered between the brand and the meeting's line
    let lines = wrap(&bold, title, 64.0, W as f32 - 2.0 * pad_x, 3);
    let line_h = 64.0 * 1.08;
    let block = line_h * lines.len() as f32;
    let top = pad_y + 34.0 + (H as f32 - 2.0 * pad_y - 34.0 - 28.0 - block) / 2.0;
    for (i, line) in lines.iter().enumerate() {
        draw(&mut img, &bold, line, 64.0, pad_x, top + line_h * i as f32 + 52.0, [0xFF, 0xFF, 0xFF]);
    }
    // the meeting's line, one row at the bottom
    let meta_line = wrap(&regular, meta, 28.0, W as f32 - 2.0 * pad_x, 1);
    if let Some(line) = meta_line.first() {
        draw(&mut img, &regular, line, 28.0, pad_x, H as f32 - pad_y - 6.0, [0xAE, 0xAD, 0xC8]);
    }
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_is_a_png_of_the_right_size_with_the_title_on_it() {
        let Ok(png) = render("Weekly sync with the platform team about the quarter's roadmap and what we ship first", "Fri, Oct 9 · 42 min · 3 people") else { return }; // a machine with no fonts has no card
        if let Ok(path) = std::env::var("CARD_OUT") {
            fs::write(path, &png).unwrap(); // to look at it
        }
        let img = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!((img.width(), img.height()), (W, H));
        // text was drawn: more than the gradient's own colors
        let white = img.pixels().filter(|p| p.0[0] > 240 && p.0[1] > 240 && p.0[2] > 240).count();
        assert!(white > 500, "{white}");
    }

    #[test]
    fn a_long_title_stops_at_three_lines_with_an_ellipsis() {
        let Ok((bold, _, _)) = fonts() else { return };
        let lines = wrap(&bold, &"palavra ".repeat(60), 64.0, 1072.0, 3);
        assert_eq!(lines.len(), 3);
        assert!(lines[2].ends_with('…'));
        assert!(lines.iter().all(|line| width(&bold, line, 64.0) <= 1072.0));
    }
}
