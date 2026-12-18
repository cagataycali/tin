// Sorting two million random integers with a comparison function passed to the sort.
package main

import (
	"cmp"
	"fmt"
	"slices"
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
	seed := int32(7)
	xs := []int32{}
	for i := 0; i < 2000000; i++ {
		seed = nextRand(seed)
		xs = append(xs, seed)
	}
	s := slices.Clone(xs)
	slices.SortFunc(s, func(a, b int32) int { return cmp.Compare(a, b) })
	for i := 1; i < len(s); i++ {
		if s[i-1] > s[i] {
			panic(fmt.Sprintf("not sorted at %d", i))
		}
	}
	check := int32(0)
	for i := 0; i < len(s); i += 1000 {
		check = (check + s[i]%1000) % 1000000
	}
	fmt.Printf("%d sorted: first %d, median %d, last %d, check %d\n", len(s), s[0], s[len(s)/2], s[len(s)-1], check)
}
