// Strings: build a text, split it, count words in a map, write JSON by hand.
package main

import (
	"fmt"
	"sort"
	"strings"
)

// Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits).
func nextRand(s int32) int32 {
	t := 16807*(s%127773) - 2836*(s/127773)
	if t <= 0 {
		return t + 2147483647
	}
	return t
}

func main() {
	syl := []string{"ka", "to", "ri", "ne", "su", "lo", "mi", "pa"}
	seed := int32(42)
	parts := make([]string, 0)
	for i := 0; i < 1000000; i++ {
		seed = nextRand(seed)
		r := int(seed % 512)
		parts = append(parts, syl[r%8]+syl[r/8%8]+syl[r/64])
	}
	text := strings.Join(parts, " ")

	counts := map[string]int{}
	for _, w := range strings.Split(text, " ") {
		counts[w]++
	}

	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fields := make([]string, 0, len(keys))
	best, bestN := "", 0
	for _, k := range keys {
		n := counts[k]
		fields = append(fields, fmt.Sprintf("\"%s\":%d", k, n))
		if n > bestN {
			best, bestN = k, n
		}
	}
	json := "{" + strings.Join(fields, ",") + "}"
	fmt.Printf("%d chars, %d distinct words, json %d chars, top %s x%d\n", len(text), len(counts), len(json), best, bestN)
}
