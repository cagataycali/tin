# Recursive Fibonacci: function-call overhead.
def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)

print(f"fib(36) = {fib(36)}")
