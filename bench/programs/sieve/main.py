# Sieve of Eratosthenes: array writes in a tight loop.
limit = 10000000
composite = [False] * limit
count = 0
largest = 0
for n in range(2, limit):
    if composite[n]:
        continue
    count += 1
    largest = n
    m = n * n
    while m < limit:
        composite[m] = True
        m += n
print(f"{count} primes below {limit}, largest {largest}")
