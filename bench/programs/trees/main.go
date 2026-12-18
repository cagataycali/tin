// Binary trees: allocate and free many small trees (the benchmarks-game shape).
package main

import "fmt"

type Tree struct{ left, right *Tree }

// an Empty tree is nil, a Node has two children (as in the Rust enum)
func make_(depth int) *Tree {
	if depth == 0 {
		return &Tree{nil, nil}
	}
	return &Tree{make_(depth - 1), make_(depth - 1)}
}

func check(t *Tree) int {
	if t == nil {
		return 0
	}
	return 1 + check(t.left) + check(t.right)
}

func main() {
	maxDepth := 16
	stretch := maxDepth + 1
	fmt.Printf("stretch tree of depth %d check: %d\n", stretch, check(make_(stretch)))
	longLived := make_(maxDepth)
	for depth := 4; depth <= maxDepth; depth += 2 {
		iterations := 1 << (maxDepth - depth + 4)
		total := 0
		for i := 0; i < iterations; i++ {
			total += check(make_(depth))
		}
		fmt.Printf("%d trees of depth %d check: %d\n", iterations, depth, total)
	}
	fmt.Printf("long lived tree of depth %d check: %d\n", maxDepth, check(longLived))
}
