// Mandelbrot set: floating-point arithmetic in nested loops.
package main

import "fmt"

func escape(cr, ci float64, limit int) int {
	zr, zi, i := 0.0, 0.0, 0
	for i < limit && zr*zr+zi*zi <= 4.0 {
		next := zr*zr - zi*zi + cr
		zi = 2.0*zr*zi + ci
		zr = next
		i++
	}
	return i
}

func main() {
	size := 800
	total, inside := 0, 0
	for row := 0; row < size; row++ {
		for col := 0; col < size; col++ {
			x := float64(col)/float64(size)*3.0 - 2.0
			y := float64(row)/float64(size)*3.0 - 1.5
			n := escape(x, y, 200)
			total += n
			if n == 200 {
				inside++
			}
		}
	}
	fmt.Printf("%dx%d: %d points inside, %d iterations\n", size, size, inside, total)
}
