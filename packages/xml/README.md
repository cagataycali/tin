# @tin/xml

Read and write XML (feeds, sitemaps, URDF): elements, attributes, text, CDATA; no DTD entities, no external fetch.

```
import "@tin/xml"

fn main() {
  match xml.parse("<robot name='arm'><link name='base'/><link name='tip'/></robot>") {
    Ok(doc) => {
      print(doc.attr("name"))
      for l in doc.all("link") { print(l.attr("name")) }
    }
    Err(why) => print(why)
  }
}
```

Reaches: nothing (pure). Not a validating parser: namespaces are part of the name, and text between child elements is joined (its position among them is not kept). Tested on small documents, not the XML conformance suite.
