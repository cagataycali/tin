# @tin/image

Image basics in pure Tin. Read an image's format and pixel size from its first bytes (PNG, JPEG, GIF, WebP, BMP), for
example to check an upload before you pass it to a model. Draw on an RGBA canvas and write it out as PNG or BMP.
The PNG uses uncompressed deflate blocks: files are larger than a compressed PNG, and every decoder reads them.
A 300×250 PNG and BMP from this package open in macOS `sips`, and Python `zlib` checked the PNG's CRCs and pixels.

```
import "@tin/image"

fn main() {
  var c = image.canvas(64, 64, 255, 255, 255, 255)
  c.rect(8, 8, 48, 48, 88, 101, 242, 255)
  print(writeBytes("badge.png", c.png()))
  match readBytes("upload.jpg") {
    Ok(b) => print(image.info(b))   // Ok(Info { format: "jpeg", mediaType: "image/jpeg", width: 640, height: 480 })
    Err(why) => print(why)
  }
}
```

Pure: no capabilities (the example's file reads and writes are its own). It does not decode pixels from files;
`std/images` makes and edits images with a model.
