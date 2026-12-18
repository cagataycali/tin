// Recursive Fibonacci: function-call overhead.
function fib(n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2)
}

console.log(`fib(36) = ${fib(36)}`)
