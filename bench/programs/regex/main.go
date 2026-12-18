// Regex and strings: build a log, find every email and status code with the standard library's regex, count by status.
package main

import (
	"fmt"
	"regexp"
	"strings"
)

func main() {
	n := 20000
	lines := make([]string, 0, n)
	for i := 0; i < n; i++ {
		status := []int{200, 201, 404, 500}[i%4]
		lines = append(lines, fmt.Sprintf("2026-11-19 12:%d:%d user%d@host%d.example.com GET /api/v1/items/%d %d %dms", i%60, i%59, i%97, i%13, i*31%10007, status, i%900))
	}
	text := strings.Join(lines, "\n")
	emails := regexp.MustCompile(`[a-z0-9]+@[a-z0-9]+\.example\.com`).FindAllString(text, -1)
	code := regexp.MustCompile(` ([0-9]{3}) [0-9]+ms`)
	errors := 0
	for _, line := range strings.Split(text, "\n") {
		if m := code.FindStringSubmatch(line); m != nil && m[1] >= "400" {
			errors++
		}
	}
	hosts := map[string]int{}
	for _, e := range emails {
		hosts[strings.Split(e, "@")[1]]++
	}
	fmt.Printf("%d chars, %d emails, %d hosts, %d error lines\n", len(text), len(emails), len(hosts), errors)
}
