// JSON: write 100,000 records as text, parse them with the standard library, sum fields, serialize again.
// Parsed into untyped values (any), like Tin's parseJson, JSON.parse and json.loads.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

func main() {
	n := 100000
	parts := make([]string, 0, n)
	for i := 0; i < n; i++ {
		active := "true"
		if i%3 == 0 {
			active = "false"
		}
		parts = append(parts, fmt.Sprintf(`{"id":%d,"name":"user%d","tags":["t%d","t%d"],"score":%d,"active":%s}`, i, i, i%7, i%11, i*7%1000, active))
	}
	text := "[" + strings.Join(parts, ",") + "]"
	var doc []any
	if err := json.Unmarshal([]byte(text), &doc); err != nil {
		panic(err)
	}
	total, tags, active := 0, 0, 0
	for _, x := range doc {
		r := x.(map[string]any)
		if r["active"].(bool) {
			active++
			total += int(r["score"].(float64))
		}
		tags += len(r["tags"].([]any))
	}
	out, err := json.Marshal(doc)
	if err != nil {
		panic(err)
	}
	fmt.Printf("%d bytes in, %d records, %d active, score %d, %d tags, %d bytes out\n", len(text), len(doc), active, total, tags, len(out))
}
