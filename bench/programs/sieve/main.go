// Sieve of Eratosthenes: array writes in a tight loop.
package main

import "fmt"

func main() {
	limit := 10_000_000
	composite := make([]bool, limit)
	count, largest := 0, 0
	for n := 2; n < limit; n++ {
		if composite[n] {
			continue
		}
		count++
		largest = n
		for m := n * n; m < limit; m += n {
			composite[m] = true
		}
	}
	fmt.Printf("%d primes below %d, largest %d\n", count, limit, largest)
}
