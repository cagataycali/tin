// Recursive Fibonacci: function-call overhead.
package main

import "fmt"

func fib(n int) int {
	if n < 2 {
		return n
	}
	return fib(n-1) + fib(n-2)
}

func main() { fmt.Printf("fib(36) = %d\n", fib(36)) }
