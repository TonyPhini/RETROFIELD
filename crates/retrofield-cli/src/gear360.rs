//! Pipeline CLI per Samsung Gear 360 (2016 SM-C200, 30 MP dual-fisheye 7776×3888):
//! - `retrofield gear360 stitch <in> <out> [--fov 195]`: dual-fisheye → equirettangolare 2:1 + XMP GPano
//! - `retrofield gear360 pinhole <in> <out> [--views 6] [--fov 90] [--size 2048]`:
//!   estrae viste prospettiche sovrapposte pronte per COLMAP / Metashape / Khimaira.

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context, Result};

pub const USAGE: &str = "  retrofield gear360 stitch <cartella|foto.jpg> <uscita> [--fov 195]
  retrofield gear360 pinhole <cartella|pano.jpg> <uscita> [--views 6] [--fov 90] [--size 2048]
";

pub fn run(args: &[&str]) -> Result<()> {
    match args {
        ["stitch", input, output, rest @ ..] => {
            let mut fov = 195.0f32;
            let mut i = 0;
            while i < rest.len() {
                if rest[i] == "--fov" && i + 1 < rest.len() {
                    fov = rest[i + 1].parse().context("valore --fov non valido")?;
                    i += 2;
                } else {
                    bail!("opzione sconosciuta: {}\n{USAGE}", rest[i]);
                }
            }
            stitch_batch(Path::new(input), Path::new(output), fov)
        }
        ["pinhole", input, output, rest @ ..] => {
            let mut views = 6u32;
            let mut fov = 90.0f32;
            let mut size = 2048u32;
            let mut i = 0;
            while i < rest.len() {
                match (rest[i], rest.get(i + 1).copied()) {
                    ("--views", Some(v)) => {
                        views = v.parse().context("valore --views non valido")?;
                        i += 2;
                    }
                    ("--fov", Some(v)) => {
                        fov = v.parse().context("valore --fov non valido")?;
                        i += 2;
                    }
                    ("--size", Some(v)) => {
                        size = v.parse().context("valore --size non valido")?;
                        i += 2;
                    }
                    _ => bail!("opzione sconosciuta: {}\n{USAGE}", rest[i]),
                }
            }
            pinhole_batch(Path::new(input), Path::new(output), views, fov, size)
        }
        _ => bail!("uso:\n{USAGE}"),
    }
}

fn collect_jpegs(input: &Path) -> Result<Vec<PathBuf>> {
    if input.is_file() {
        return Ok(vec![input.to_path_buf()]);
    }
    if !input.is_dir() {
        bail!("percorso non trovato: {}", input.display());
    }
    let mut files = Vec::new();
    for entry in std::fs::read_dir(input)? {
        let p = entry?.path();
        if p.is_file() {
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_lowercase);
            if matches!(ext.as_deref(), Some("jpg" | "jpeg")) {
                files.push(p);
            }
        }
    }
    files.sort();
    Ok(files)
}

fn require_ffmpeg() -> Result<()> {
    let ok = Command::new("ffmpeg")
        .arg("-version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ok {
        bail!("ffmpeg non trovato nel PATH (su Mac: brew install ffmpeg)");
    }
    Ok(())
}

/// Costruisce il pacchetto XMP GPano standard (Photo Sphere) per riconoscere la foto come 360°.
pub fn build_gpano_xmp(width: u32, height: u32) -> String {
    format!(
        "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\
<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:GPano=\"http://ns.google.com/photos/1.0/panorama/\">\
<GPano:ProjectionType>equirectangular</GPano:ProjectionType>\
<GPano:UsePanoramaViewer>True</GPano:UsePanoramaViewer>\
<GPano:FullPanoWidthPixels>{width}</GPano:FullPanoWidthPixels>\
<GPano:FullPanoHeightPixels>{height}</GPano:FullPanoHeightPixels>\
<GPano:CroppedAreaImageWidthPixels>{width}</GPano:CroppedAreaImageWidthPixels>\
<GPano:CroppedAreaImageHeightPixels>{height}</GPano:CroppedAreaImageHeightPixels>\
<GPano:CroppedAreaLeftPixels>0</GPano:CroppedAreaLeftPixels>\
<GPano:CroppedAreaTopPixels>0</GPano:CroppedAreaTopPixels>\
</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>"
    )
}

/// Inserisce il segmento APP1 XMP GPano subito dopo il marker SOI (0xFFD8) di un JPEG.
pub fn inject_gpano_xmp(jpeg: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    if jpeg.len() < 4 || jpeg[0] != 0xff || jpeg[1] != 0xd8 {
        bail!("file JPEG non valido");
    }
    let ns = b"http://ns.adobe.com/xap/1.0/\0";
    let xmp = build_gpano_xmp(width, height);
    let payload_len = ns.len() + xmp.len();
    let seg_len = payload_len + 2;
    if seg_len > u16::MAX as usize {
        bail!("pacchetto XMP troppo grande");
    }
    let mut out = Vec::with_capacity(jpeg.len() + 2 + seg_len);
    out.extend_from_slice(&jpeg[..2]); // SOI
    out.push(0xff);
    out.push(0xe1); // APP1
    out.extend_from_slice(&(seg_len as u16).to_be_bytes());
    out.extend_from_slice(ns);
    out.extend_from_slice(xmp.as_bytes());
    out.extend_from_slice(&jpeg[2..]);
    Ok(out)
}

fn stitch_batch(input: &Path, output: &Path, fov: f32) -> Result<()> {
    require_ffmpeg()?;
    let list = collect_jpegs(input)?;
    if list.is_empty() {
        bail!("nessun file JPEG trovato in {}", input.display());
    }
    std::fs::create_dir_all(output)?;
    let filter = format!("v360=dfisheye:e:ih_fov={fov}:iv_fov={fov}:interp=cubic");
    for (i, src) in list.iter().enumerate() {
        let stem = src
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("pano");
        let dst = output.join(format!("{stem}_equirect.jpg"));
        println!("[{}/{}] stitch {} → {}", i + 1, list.len(), src.display(), dst.display());
        let status = Command::new("ffmpeg")
            .args(["-y", "-loglevel", "error", "-i"])
            .arg(src)
            .args(["-vf", &filter, "-q:v", "2"])
            .arg(&dst)
            .status()
            .context("avvio ffmpeg fallito")?;
        if !status.success() {
            bail!("ffmpeg stitch fallito su {}", src.display());
        }
        let raw = std::fs::read(&dst)?;
        let tagged = inject_gpano_xmp(&raw, 7776, 3888)?;
        std::fs::write(&dst, tagged)?;
    }
    println!("ok: {} panorami equirettangolari con XMP GPano in {}", list.len(), output.display());
    Ok(())
}

fn pinhole_batch(input: &Path, output: &Path, views: u32, fov: f32, size: u32) -> Result<()> {
    require_ffmpeg()?;
    if !(3..=24).contains(&views) {
        bail!("--views deve essere tra 3 e 24");
    }
    let list = collect_jpegs(input)?;
    if list.is_empty() {
        bail!("nessun file JPEG trovato in {}", input.display());
    }
    std::fs::create_dir_all(output)?;
    let step = 360.0 / views as f32;
    let mut total = 0usize;
    for src in &list {
        let stem = src
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("pano");
        for k in 0..views {
            let yaw = -180.0 + k as f32 * step;
            let dst = output.join(format!("{stem}_v{k:02}_yaw{:.0}.jpg", yaw + 180.0));
            let filter = format!("v360=e:flat:h_fov={fov}:v_fov={fov}:w={size}:h={size}:yaw={yaw}:pitch=0:interp=cubic");
            let status = Command::new("ffmpeg")
                .args(["-y", "-loglevel", "error", "-i"])
                .arg(src)
                .args(["-vf", &filter, "-q:v", "2"])
                .arg(&dst)
                .status()
                .context("avvio ffmpeg fallito")?;
            if !status.success() {
                bail!("ffmpeg pinhole fallito su {}", src.display());
            }
            total += 1;
        }
    }
    println!(
        "ok: {total} viste pinhole ({size}×{size}, FOV {fov}°) pronte per COLMAP/Metashape in {}",
        output.display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injects_gpano_xmp_into_minimal_jpeg() {
        let minimal = [0xffu8, 0xd8, 0xff, 0xd9];
        let out = inject_gpano_xmp(&minimal, 7776, 3888).unwrap();
        assert_eq!(&out[0..2], &[0xff, 0xd8]);
        assert_eq!(&out[2..4], &[0xff, 0xe1]);
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("http://ns.adobe.com/xap/1.0/"));
        assert!(text.contains("<GPano:ProjectionType>equirectangular</GPano:ProjectionType>"));
        assert!(text.contains("<GPano:FullPanoWidthPixels>7776</GPano:FullPanoWidthPixels>"));
        assert_eq!(&out[out.len() - 2..], &[0xff, 0xd9]);
    }
}
