# The 100 tasks. Each: id, prompt (stdin -> stdout spec), ref (Python reference), inputs.
# Expected outputs are produced by running `ref` on each input (gen_tasks.py) — never typed by hand.
T = []
def t(id, prompt, ref, inputs): T.append(dict(id=id, prompt=prompt.strip(), ref=ref.strip()+"\n", inputs=inputs))

# ---------- numbers ----------
t("sum-two", "Read two integers a and b separated by a space on one line. Print a + b.",
  "a,b=map(int,input().split());print(a+b)", ["1 2\n","-5 5\n","1000000 2345678\n","0 0\n"])
t("abs-diff", "Read two integers on one line. Print the absolute difference.",
  "a,b=map(int,input().split());print(abs(a-b))", ["3 10\n","10 3\n","-4 4\n","7 7\n"])
t("factorial", "Read an integer n (0 <= n <= 20). Print n! (factorial).",
  "import math;print(math.factorial(int(input())))", ["0\n","5\n","10\n","20\n"])
t("fib-n", "Read n (0 <= n <= 80). Print the n-th Fibonacci number, with fib(0)=0, fib(1)=1.",
  "n=int(input());a,b=0,1\nfor _ in range(n): a,b=b,a+b\nprint(a)", ["0\n","1\n","10\n","50\n","80\n"])
t("is-prime", "Read an integer n (1 <= n <= 10^9). Print `yes` if n is prime, else `no`.",
  "n=int(input())\ndef p(n):\n  if n<2:return False\n  i=2\n  while i*i<=n:\n    if n%i==0:return False\n    i+=1\n  return True\nprint('yes' if p(n) else 'no')", ["1\n","2\n","15\n","97\n","999999937\n","1000000000\n"])
t("gcd", "Read two positive integers on one line. Print their greatest common divisor.",
  "import math;a,b=map(int,input().split());print(math.gcd(a,b))", ["12 18\n","17 5\n","100 10\n","1071 462\n"])
t("lcm", "Read two positive integers on one line (each <= 10^6). Print their least common multiple.",
  "import math;a,b=map(int,input().split());print(a*b//math.gcd(a,b))", ["4 6\n","7 13\n","10 10\n","999999 1000000\n"])
t("digit-sum", "Read a non-negative integer n. Print the sum of its decimal digits.",
  "print(sum(int(c) for c in input().strip()))", ["0\n","9\n","12345\n","999999999\n"])
t("reverse-int", "Read a non-negative integer n. Print its digits reversed as an integer (no leading zeros, so 120 -> 21).",
  "print(int(input().strip()[::-1]))", ["123\n","120\n","0\n","1000\n","908070\n"])
t("collatz-steps", "Read a positive integer n. Count the steps of the Collatz process (n even -> n/2, odd -> 3n+1) until n becomes 1. Print the count.",
  "n=int(input());c=0\nwhile n!=1:\n  n=n//2 if n%2==0 else 3*n+1;c+=1\nprint(c)", ["1\n","6\n","27\n","97\n"])
t("sum-range", "Read two integers a <= b. Print the sum of all integers from a to b inclusive.",
  "a,b=map(int,input().split());print(sum(range(a,b+1)))", ["1 10\n","-3 3\n","5 5\n","1 100000\n"])
t("count-divisors", "Read a positive integer n (<= 10^6). Print how many positive divisors it has.",
  "n=int(input());print(sum(1 for d in range(1,n+1) if n%d==0))", ["1\n","12\n","13\n","720720\n"])
t("perfect-number", "Read a positive integer n (<= 10^6). Print `yes` if n equals the sum of its proper divisors, else `no`.",
  "n=int(input());print('yes' if n>1 and sum(d for d in range(1,n) if n%d==0)==n else 'no')", ["6\n","28\n","12\n","1\n","8128\n"])
t("power-mod", "Read three integers b, e, m (m >= 1, e >= 0, all <= 10^9). Print b^e mod m.",
  "b,e,m=map(int,input().split());print(pow(b,e,m))", ["2 10 1000\n","3 0 7\n","123456789 987654321 1000000007\n","5 3 1\n"])
t("to-binary", "Read a non-negative integer n. Print its binary representation without leading zeros (0 prints `0`).",
  "print(bin(int(input()))[2:])", ["0\n","1\n","10\n","255\n","1024\n"])
t("from-binary", "Read a string of 0s and 1s (at most 60 chars). Print its value as a decimal integer.",
  "print(int(input().strip(),2))", ["0\n","1\n","1010\n","11111111\n","100000000000000000000000000000000000000\n"])
t("count-bits", "Read a non-negative integer n (< 2^62). Print the number of 1 bits in its binary form.",
  "print(bin(int(input())).count('1'))", ["0\n","7\n","1024\n","4611686018427387903\n"])
t("primes-below", "Read n (2 <= n <= 100000). Print how many primes are strictly less than n.",
  "n=int(input());s=[True]*n;s[0]=s[1]=False\nfor i in range(2,int(n**.5)+1):\n  if s[i]:\n    for j in range(i*i,n,i):s[j]=False\nprint(sum(s))", ["2\n","10\n","100\n","100000\n"])
t("armstrong", "Read a positive integer n. It is an Armstrong number if the sum of each digit raised to the number of digits equals n. Print `yes` or `no`.",
  "s=input().strip();k=len(s);print('yes' if sum(int(c)**k for c in s)==int(s) else 'no')", ["153\n","9474\n","10\n","1\n","9475\n"])
t("mean-rounded", "Read a line of integers separated by spaces (at least one). Print their mean with exactly 2 digits after the decimal point.",
  "x=list(map(int,input().split()));print('%.2f'%(sum(x)/len(x)))", ["1 2 3 4\n","5\n","1 2\n","-1 -2 -4\n","10 20 30\n"])

# ---------- strings ----------
t("reverse-string", "Read one line. Print it reversed (ASCII only).",
  "print(input()[::-1])", ["hello\n","a\n","racecar\n","Hello, World!\n"])
t("palindrome", "Read one line of lowercase letters. Print `yes` if it reads the same backwards, else `no`.",
  "s=input().strip();print('yes' if s==s[::-1] else 'no')", ["racecar\n","abba\n","abc\n","a\n"])
t("vowel-count", "Read one line. Print how many characters are vowels (a, e, i, o, u, upper or lower case).",
  "print(sum(1 for c in input() if c in 'aeiouAEIOU'))", ["hello world\n","AEIOU\n","rhythm\n","Programming In Tin\n"])
t("word-count", "Read one line. Print the number of words (words are separated by one or more spaces; leading/trailing spaces may exist).",
  "print(len(input().split()))", ["hello world\n","  many   spaces here \n","one\n","a b c d e f\n"])
t("capitalize-words", "Read one line of lowercase words separated by single spaces. Print it with the first letter of every word upper-cased.",
  "print(' '.join(w[:1].upper()+w[1:] for w in input().split(' ')))", ["hello world\n","the quick brown fox\n","a\n"])
t("count-char", "The first line is a string s, the second line a single character c. Print how many times c appears in s.",
  "s=input();c=input();print(s.count(c))", ["banana\na\n","hello\nz\n","aaaa\na\n","mississippi\ns\n"])
t("anagram", "Read two lowercase words on one line separated by a space. Print `yes` if they are anagrams of each other, else `no`.",
  "a,b=input().split();print('yes' if sorted(a)==sorted(b) else 'no')", ["listen silent\n","abc abd\n","aab aba\n","abc ab\n"])
t("longest-word", "Read one line of words separated by single spaces. Print the longest word; if tied, the first one.",
  "w=input().split(' ');print(max(w,key=len))", ["the quick brown fox\n","a bb cc\n","hello\n","one three five seven\n"])
t("rle", "Read a line of lowercase letters. Print its run-length encoding: each run as the letter followed by the run length (aaabcc -> a3b1c2).",
  "s=input().strip();o='';i=0\nwhile i<len(s):\n  j=i\n  while j<len(s) and s[j]==s[i]:j+=1\n  o+=s[i]+str(j-i);i=j\nprint(o)", ["aaabcc\n","a\n","abc\n","zzzzzzzzzzzz\n"])
t("rle-decode", "Read a run-length string like a3b1c2 (a letter followed by a positive count, counts may have several digits). Print the decoded string.",
  "import re;print(''.join(c*int(n) for c,n in re.findall(r'([a-z])(\\d+)',input())))", ["a3b1c2\n","x1\n","q12\n","a2b10c1\n"])
t("caesar", "The first line is an integer k (0..25), the second a line of text. Shift every lowercase and uppercase letter forward by k in the alphabet (wrapping around); keep other characters. Print the result.",
  "k=int(input());s=input()\ndef f(c):\n  if c.islower():return chr((ord(c)-97+k)%26+97)\n  if c.isupper():return chr((ord(c)-65+k)%26+65)\n  return c\nprint(''.join(map(f,s)))", ["3\nabc xyz\n","1\nHello, World!\n","0\nsame\n","25\nAbZ\n"])
t("remove-dupes-chars", "Read one line. Print it with every repeated character removed, keeping the first occurrence of each (banana -> ban).",
  "s=input();seen=set();o=''\nfor c in s:\n  if c not in seen: seen.add(c);o+=c\nprint(o)", ["banana\n","abc\n","aaaa\n","hello world\n"])
t("is-pangram", "Read one line. Print `yes` if it contains every letter a-z at least once (ignoring case), else `no`.",
  "s=input().lower();print('yes' if set('abcdefghijklmnopqrstuvwxyz')<=set(s) else 'no')", ["The quick brown fox jumps over the lazy dog\n","hello\n","abcdefghijklmnopqrstuvwxyZ\n"])
t("char-freq", "Read a line of lowercase letters. For each distinct letter in alphabetical order, print a line `letter count`.",
  "from collections import Counter;c=Counter(input().strip())\nfor k in sorted(c):print(k,c[k])", ["banana\n","abc\n","zzza\n"])
t("first-unique", "Read a line of lowercase letters. Print the first character that appears exactly once, or `none`.",
  "s=input().strip()\nfor c in s:\n  if s.count(c)==1: print(c);break\nelse: print('none')", ["leetcode\n","aabb\n","abcabd\n","z\n"])
t("acronym", "Read one line of words separated by spaces. Print the upper-cased first letters of the words joined together.",
  "print(''.join(w[0].upper() for w in input().split()))", ["portable network graphics\n","as soon as possible\n","tin\n"])
t("snake-to-camel", "Read one identifier in snake_case (lowercase letters and underscores, no leading/trailing/double underscores). Print it in camelCase.",
  "p=input().strip().split('_');print(p[0]+''.join(x.capitalize() for x in p[1:]))", ["hello_world\n","a_b_c\n","single\n","make_it_work_now\n"])
t("camel-to-snake", "Read one identifier in camelCase (ASCII letters). Print it in snake_case (lowercase, an underscore before each former capital).",
  "print(''.join('_'+c.lower() if c.isupper() else c for c in input().strip()))", ["helloWorld\n","aBC\n","single\n","makeItWorkNow\n"])
t("collapse-spaces", "Read one line. Collapse every run of spaces into one space and remove leading and trailing spaces. Print the result.",
  "print(' '.join(input().split()))", ["  hello    world  \n","a b\n","   x\n","no-spaces\n"])
t("count-substring", "The first line is a text, the second a pattern (non-empty). Print how many times the pattern occurs in the text, counting overlapping occurrences.",
  "s=input();p=input();print(sum(1 for i in range(len(s)-len(p)+1) if s[i:i+len(p)]==p))", ["aaaa\naa\n","abcabc\nabc\n","hello\nz\n","abababa\naba\n"])
t("reverse-words", "Read one line of words separated by single spaces. Print the words in reverse order separated by single spaces.",
  "print(' '.join(input().split(' ')[::-1]))", ["hello world\n","one two three\n","single\n"])
t("is-digits", "Read one line. Print `yes` if it is non-empty and consists only of characters 0-9, else `no`.",
  "s=input();print('yes' if s and all('0'<=c<='9' for c in s) else 'no')", ["12345\n","12a45\n","0\n","-1\n"])
t("hamming", "Read two lowercase strings of equal length on two lines. Print the number of positions where they differ.",
  "a=input();b=input();print(sum(x!=y for x,y in zip(a,b)))", ["karolin\nkathrin\n","abc\nabc\n","aaaa\nbbbb\n"])
t("common-prefix", "The first line is n, followed by n lines of lowercase words. Print the longest common prefix of all words (print an empty line if none).",
  "n=int(input());w=[input() for _ in range(n)];import os;print(os.path.commonprefix(w))", ["3\nflower\nflow\nflight\n","2\ndog\ncar\n","1\nalone\n","3\ninterview\ninternet\ninterval\n"])
t("balanced-parens", "Read one line made of the characters ()[]{}. Print `yes` if the brackets are balanced and properly nested, else `no`.",
  "s=input().strip();st=[];m={')':'(',']':'[','}':'{'};ok=True\nfor c in s:\n  if c in '([{':st.append(c)\n  elif not st or st.pop()!=m[c]:ok=False;break\nprint('yes' if ok and not st else 'no')", ["()[]{}\n","([)]\n","{[()]}\n","((\n","]\n"])

# ---------- arrays ----------
t("max-of-list", "Read a line of integers separated by spaces. Print the largest.",
  "print(max(map(int,input().split())))", ["3 1 4 1 5\n","-7 -3 -9\n","42\n"])
t("min-max", "Read a line of integers. Print the minimum and the maximum separated by a space.",
  "x=list(map(int,input().split()));print(min(x),max(x))", ["3 1 4 1 5\n","7\n","-1 0 1\n"])
t("sort-ints", "Read a line of integers. Print them sorted ascending, separated by single spaces.",
  "print(' '.join(map(str,sorted(map(int,input().split())))))", ["3 1 2\n","5 -1 3 -1\n","1\n","9 8 7 6 5 4 3 2 1 0\n"])
t("sort-desc", "Read a line of integers. Print them sorted descending, separated by single spaces.",
  "print(' '.join(map(str,sorted(map(int,input().split()),reverse=True))))", ["3 1 2\n","5 -1 3 -1\n","1\n"])
t("second-largest", "Read a line of integers with at least two distinct values. Print the second largest distinct value.",
  "x=sorted(set(map(int,input().split())));print(x[-2])", ["3 1 4 1 5\n","5 5 4\n","-1 -2\n","10 10 10 9\n"])
t("count-even", "Read a line of integers. Print how many are even.", "print(sum(1 for v in map(int,input().split()) if v%2==0))", ["1 2 3 4\n","1 3 5\n","0 -2 7\n"])
t("dedupe-ordered", "Read a line of integers. Print them with duplicates removed, keeping first occurrences in order, separated by spaces.",
  "s=set();o=[]\nfor v in input().split():\n  if v not in s: s.add(v);o.append(v)\nprint(' '.join(o))", ["1 2 1 3 2\n","5 5 5\n","4 3 2 1\n"])
t("running-sum", "Read a line of integers. Print the running (prefix) sums, separated by spaces.",
  "import itertools;print(' '.join(map(str,itertools.accumulate(map(int,input().split())))))", ["1 2 3 4\n","5\n","-1 1 -1 1\n"])
t("rotate-left", "The first line is k (k >= 0), the second a line of integers. Rotate the list left by k positions (k may exceed the length) and print it, space separated.",
  "k=int(input());x=input().split();k%=len(x);print(' '.join(x[k:]+x[:k]))", ["1\n1 2 3 4\n","5\n1 2 3\n","0\n9 8\n","4\n1 2 3 4\n"])
t("reverse-list", "Read a line of integers. Print them in reverse order, space separated.", "print(' '.join(input().split()[::-1]))", ["1 2 3\n","7\n","5 4 3 2 1\n"])
t("max-subarray", "Read a line of integers (at least one). Print the largest sum of a non-empty contiguous subarray.",
  "x=list(map(int,input().split()));b=c=x[0]\nfor v in x[1:]:\n  c=max(v,c+v);b=max(b,c)\nprint(b)", ["-2 1 -3 4 -1 2 1 -5 4\n","-3 -1 -2\n","5\n","1 2 3\n"])
t("two-sum", "The first line is a target t, the second a line of integers. Print the indices i<j (0-based) of the first pair (smallest j, then smallest i) whose values sum to t, as `i j`, or `none`.",
  "t=int(input());x=list(map(int,input().split()))\nfor j in range(len(x)):\n  for i in range(j):\n    if x[i]+x[j]==t: print(i,j); raise SystemExit\nprint('none')", ["9\n2 7 11 15\n","6\n3 2 4\n","10\n1 2 3\n","6\n3 3\n"])
t("median", "Read a line of integers. Print the median; for an even count, the mean of the two middle values with one digit after the decimal point (e.g. 2.5); for an odd count, the integer itself.",
  "x=sorted(map(int,input().split()));n=len(x)\nprint(x[n//2] if n%2 else '%.1f'%((x[n//2-1]+x[n//2])/2))", ["3 1 2\n","4 1 3 2\n","5\n","1 2\n","10 20 30 40\n"])
t("mode", "Read a line of integers. Print the value that appears most often; if tied, the smallest such value.",
  "from collections import Counter;c=Counter(map(int,input().split()));m=max(c.values());print(min(k for k in c if c[k]==m))", ["1 2 2 3 3\n","5\n","4 4 1 1 1\n","-1 -1 2 2\n"])
t("merge-sorted", "Read two lines, each a sorted list of integers. Print the merged sorted list, space separated.",
  "a=list(map(int,input().split()));b=list(map(int,input().split()));print(' '.join(map(str,sorted(a+b))))", ["1 3 5\n2 4 6\n","1 1\n1\n","-5 0\n3 9 12\n"])
t("binary-search", "The first line is a sorted list of distinct integers, the second a target. Print the 0-based index of the target, or -1.",
  "x=list(map(int,input().split()));t=int(input());print(x.index(t) if t in x else -1)", ["1 3 5 7 9\n7\n","1 3 5\n4\n","2\n2\n","-10 -5 0 5\n-10\n"])
t("chunk", "The first line is a size k >= 1, the second a line of integers. Print the list split into chunks of k (last may be shorter), one chunk per line, values space separated.",
  "k=int(input());x=input().split()\nfor i in range(0,len(x),k):print(' '.join(x[i:i+k]))", ["2\n1 2 3 4 5\n","3\n1 2 3\n","5\n1 2\n"])
t("pairs-product", "Read a line of integers a1..an. Print the dot product of the list with its reverse (sum of a[i]*a[n-1-i]).",
  "x=list(map(int,input().split()));print(sum(a*b for a,b in zip(x,x[::-1])))", ["1 2 3\n","4\n","1 -1\n","2 3 4 5\n"])
t("missing-number", "Read a line containing every integer from 0 to n exactly once except one. Print the missing one.",
  "x=list(map(int,input().split()));n=len(x);print(n*(n+1)//2-sum(x))", ["3 0 1\n","0 1\n","9 6 4 2 3 5 7 0 1\n","1\n"])
t("move-zeros", "Read a line of integers. Print them with all zeros moved to the end, other values keeping their order.",
  "x=input().split();print(' '.join([v for v in x if v!='0']+[v for v in x if v=='0']))", ["0 1 0 3 12\n","0\n","1 2\n","0 0 1\n"])
t("is-sorted", "Read a line of integers. Print `yes` if they are in non-decreasing order, else `no`.",
  "x=list(map(int,input().split()));print('yes' if x==sorted(x) else 'no')", ["1 2 2 3\n","3 2\n","5\n","-1 0 -1\n"])
t("longest-increasing-run", "Read a line of integers. Print the length of the longest run of strictly increasing consecutive values.",
  "x=list(map(int,input().split()));b=c=1\nfor i in range(1,len(x)):\n  c=c+1 if x[i]>x[i-1] else 1;b=max(b,c)\nprint(b)", ["1 3 5 4 7\n","2 2 2\n","1 2 3 4\n","5\n"])
t("matrix-transpose", "The first line has r and c. Then r lines of c integers. Print the transpose: c lines of r integers, space separated.",
  "r,c=map(int,input().split());m=[input().split() for _ in range(r)]\nfor j in range(c):print(' '.join(m[i][j] for i in range(r)))", ["2 3\n1 2 3\n4 5 6\n","1 1\n7\n","3 2\n1 2\n3 4\n5 6\n"])
t("matrix-diag-sum", "The first line is n, then n lines of n integers. Print the sum of both diagonals (the centre counted once when n is odd).",
  "n=int(input());m=[list(map(int,input().split())) for _ in range(n)];s=sum(m[i][i]+m[i][n-1-i] for i in range(n))\nif n%2:s-=m[n//2][n//2]\nprint(s)", ["3\n1 2 3\n4 5 6\n7 8 9\n","2\n1 2\n3 4\n","1\n5\n"])
t("product-except-self", "Read a line of integers. For each position print the product of all the other values, space separated.",
  "x=list(map(int,input().split()));o=[]\nfor i in range(len(x)):\n  p=1\n  for j,v in enumerate(x):\n    if j!=i:p*=v\n  o.append(p)\nprint(' '.join(map(str,o)))", ["1 2 3 4\n","2 3\n","0 4 5\n","-1 1 0 -3 3\n"])

# ---------- maps / counting ----------
t("word-freq", "Read one line of lowercase words separated by spaces. Print each distinct word with its count as `word count`, sorted by count descending, then word ascending.",
  "from collections import Counter;c=Counter(input().split())\nfor w,n in sorted(c.items(),key=lambda p:(-p[1],p[0])):print(w,n)", ["the cat the dog the end\n","a b a b\n","one\n"])
t("group-anagrams", "The first line is n, then n lowercase words. Group words that are anagrams. Sort words inside each group; sort groups by their first word; print one group per line, space separated.",
  "n=int(input());g={}\nfor _ in range(n):\n  w=input();g.setdefault(''.join(sorted(w)),[]).append(w)\nfor grp in sorted((sorted(v) for v in g.values()),key=lambda v:v[0]):print(' '.join(grp))", ["6\neat\ntea\ntan\nate\nnat\nbat\n","1\nx\n","3\nab\nba\ncd\n"])
t("isomorphic", "Read two lowercase strings of equal length on one line. Print `yes` if there is a one-to-one letter mapping turning the first into the second, else `no`.",
  "a,b=input().split();print('yes' if len(set(a))==len(set(b))==len(set(zip(a,b))) else 'no')", ["egg add\n","foo bar\n","paper title\n","ab aa\n"])
t("majority", "Read a line of integers. Print the value that appears more than half the time, or `none`.",
  "from collections import Counter;x=input().split();v,c=Counter(x).most_common(1)[0];print(v if c*2>len(x) else 'none')", ["3 2 3\n","2 2 1 1 1 2 2\n","1 2 3\n","7\n"])
t("char-histogram", "Read one line of lowercase letters. For each distinct letter, in order of first appearance, print `letter` followed by a space and as many `*` as its count.",
  "s=input().strip();d={}\nfor c in s:d[c]=d.get(c,0)+1\nfor k,v in d.items():print(k,'*'*v)", ["banana\n","abc\n","zz\n"])
t("unique-count", "Read a line of integers. Print how many distinct values there are.", "print(len(set(input().split())))", ["1 2 2 3\n","5 5 5\n","1 2 3 4\n"])
t("intersection", "Read two lines of integers. Print the distinct values present in both, ascending, space separated (print an empty line if none).",
  "a=set(map(int,input().split()));b=set(map(int,input().split()));print(' '.join(map(str,sorted(a&b))))", ["1 2 2 3\n2 3 4\n","1 2\n3 4\n","5 1 5\n5\n"])
t("phonebook", "The first line is n, then n lines `name number`, then one line with a name. Print that name's number, or `not found`. Later entries override earlier ones.",
  "n=int(input());d={}\nfor _ in range(n):\n  k,v=input().split();d[k]=v\nprint(d.get(input().strip(),'not found'))", ["2\nada 123\nbob 456\nbob\n","1\nada 1\neve\n","2\nx 1\nx 2\nx\n"])
t("letters-sorted-by-freq", "Read a line of lowercase letters. Print the distinct letters sorted by count descending, ties alphabetically, as one string.",
  "from collections import Counter;c=Counter(input().strip());print(''.join(sorted(c,key=lambda k:(-c[k],k))))", ["tree\n","banana\n","abc\n"])
t("top-k", "The first line is k, the second a line of integers. Print the k most frequent values (ties: smaller value first), ordered by frequency then value, space separated.",
  "from collections import Counter;k=int(input());c=Counter(map(int,input().split()));print(' '.join(str(v) for v in sorted(c,key=lambda v:(-c[v],v))[:k]))", ["2\n1 1 1 2 2 3\n","1\n5\n","3\n4 4 1 1 2 3\n"])

# ---------- parsing / records ----------
t("csv-sum-column", "The first line is a CSV header, then rows (until end of input). The column named `amount` holds integers. Print the sum of that column.",
  "import sys;L=sys.stdin.read().split('\\n');h=L[0].split(',');i=h.index('amount');print(sum(int(r.split(',')[i]) for r in L[1:] if r.strip()))", ["name,amount\nada,10\nbob,5\n","amount,x\n1,a\n2,b\n3,c\n","id,amount,note\n1,-4,hi\n"])
t("parse-time", "Read a time `HH:MM:SS`. Print the total number of seconds since midnight.",
  "h,m,s=map(int,input().split(':'));print(h*3600+m*60+s)", ["00:00:00\n","01:02:03\n","23:59:59\n","12:00:00\n"])
t("format-seconds", "Read a number of seconds n (0 <= n < 360000). Print it as `HH:MM:SS` with two digits each.",
  "n=int(input());print('%02d:%02d:%02d'%(n//3600,n//60%60,n%60))", ["0\n","3661\n","86399\n","359999\n"])
t("kv-parse", "Read one line of `key=value` pairs separated by `;`. Print the keys sorted alphabetically, each as `key: value` on its own line.",
  "d=dict(p.split('=',1) for p in input().strip().split(';') if p)\nfor k in sorted(d):print(k+': '+d[k])", ["b=2;a=1\n","name=tin;lang=yes;x=y=z\n","only=one\n"])
t("ipv4-valid", "Read one line. Print `yes` if it is a valid IPv4 address (four decimal parts 0-255 separated by dots, no leading zeros except `0` itself), else `no`.",
  "s=input().strip();p=s.split('.')\nok=len(p)==4 and all(x.isdigit() and str(int(x))==x and int(x)<=255 for x in p)\nprint('yes' if ok else 'no')", ["192.168.0.1\n","256.1.1.1\n","1.2.3\n","01.2.3.4\n","0.0.0.0\n"])
t("eval-rpn", "Read one line: a Reverse Polish Notation expression of integers and + - * separated by spaces. Print its value.",
  "st=[]\nfor tok in input().split():\n  if tok in '+-*':\n    b=st.pop();a=st.pop();st.append(a+b if tok=='+' else a-b if tok=='-' else a*b)\n  else: st.append(int(tok))\nprint(st[0])", ["2 1 + 3 *\n","5 1 2 + 4 * + 3 -\n","7\n","3 4 -\n"])
t("simple-calc", "Read one line `a op b` where a, b are integers and op is one of + - * /. Print the result; `/` is integer division truncating toward zero, and dividing by zero prints `error`.",
  "a,o,b=input().split();a=int(a);b=int(b)\nif o=='+':print(a+b)\nelif o=='-':print(a-b)\nelif o=='*':print(a*b)\nelif b==0:print('error')\nelse:print(int(a/b))", ["3 + 4\n","10 / 3\n","-7 / 2\n","5 / 0\n","6 * -7\n"])
t("grade-letter", "Read lines `name score` until end of input. Print each as `name letter` where letter is A (>=90), B (>=80), C (>=70), D (>=60) or F.",
  "import sys\nfor l in sys.stdin.read().split('\\n'):\n  if not l.strip():continue\n  n,s=l.split();s=int(s);print(n,'A' if s>=90 else 'B' if s>=80 else 'C' if s>=70 else 'D' if s>=60 else 'F')", ["ada 95\nbob 81\ncy 59\n","x 70\ny 60\n","z 100\n"])
t("bank-balance", "Read lines `deposit N` or `withdraw N` until end of input, starting from balance 0. A withdraw that would go below 0 is ignored. Print the final balance.",
  "import sys;b=0\nfor l in sys.stdin.read().split('\\n'):\n  if not l.strip():continue\n  op,n=l.split();n=int(n)\n  if op=='deposit':b+=n\n  elif b>=n:b-=n\nprint(b)", ["deposit 100\nwithdraw 30\n","withdraw 5\n","deposit 10\nwithdraw 20\ndeposit 5\nwithdraw 15\n"])
t("roman-to-int", "Read a Roman numeral (I V X L C D M, value 1..3999). Print its integer value.",
  "v={'I':1,'V':5,'X':10,'L':50,'C':100,'D':500,'M':1000};s=input().strip();t=0\nfor i,c in enumerate(s):\n  t+=-v[c] if i+1<len(s) and v[s[i+1]]>v[c] else v[c]\nprint(t)", ["III\n","IV\n","MCMXCIV\n","MMMCMXCIX\n","LVIII\n"])

# ---------- algorithms ----------
t("int-to-roman", "Read an integer 1..3999. Print it as a Roman numeral.",
  "n=int(input());o=''\nfor v,s in [(1000,'M'),(900,'CM'),(500,'D'),(400,'CD'),(100,'C'),(90,'XC'),(50,'L'),(40,'XL'),(10,'X'),(9,'IX'),(5,'V'),(4,'IV'),(1,'I')]:\n  while n>=v:o+=s;n-=v\nprint(o)", ["3\n","4\n","1994\n","3999\n","58\n"])
t("fizzbuzz-n", "Read n. Print the numbers 1..n one per line, but Fizz for multiples of 3, Buzz for multiples of 5, FizzBuzz for both.",
  "for i in range(1,int(input())+1):print('FizzBuzz' if i%15==0 else 'Fizz' if i%3==0 else 'Buzz' if i%5==0 else i)", ["15\n","1\n","5\n"])
t("pascal-row", "Read n (0 <= n <= 30). Print row n of Pascal's triangle, space separated (row 0 is `1`).",
  "import math;n=int(input());print(' '.join(str(math.comb(n,k)) for k in range(n+1)))", ["0\n","1\n","4\n","30\n"])
t("triangle-stars", "Read n >= 1. Print a right triangle of `*`: line i (1..n) has i stars.",
  "for i in range(1,int(input())+1):print('*'*i)", ["1\n","3\n","5\n"])
t("climb-stairs", "Read n (1 <= n <= 80). Print the number of ways to climb n stairs taking 1 or 2 steps at a time.",
  "n=int(input());a,b=1,1\nfor _ in range(n):a,b=b,a+b\nprint(a)", ["1\n","2\n","5\n","80\n"])
t("coin-change", "The first line is an amount (0..10000), the second a line of coin values. Print the fewest coins that make the amount, or -1 if impossible.",
  "a=int(input());c=list(map(int,input().split()));INF=10**9;d=[0]+[INF]*a\nfor i in range(1,a+1):\n  for x in c:\n    if x<=i and d[i-x]+1<d[i]:d[i]=d[i-x]+1\nprint(d[a] if d[a]<INF else -1)", ["11\n1 2 5\n","3\n2\n","0\n1\n","10000\n7 13 29\n"])
t("lcs-length", "Read two lowercase strings on two lines. Print the length of their longest common subsequence.",
  "a=input();b=input();d=[[0]*(len(b)+1) for _ in range(len(a)+1)]\nfor i in range(len(a)):\n  for j in range(len(b)):\n    d[i+1][j+1]=d[i][j]+1 if a[i]==b[j] else max(d[i][j+1],d[i+1][j])\nprint(d[-1][-1])", ["abcde\nace\n","abc\ndef\n","aggtab\ngxtxayb\n"])
t("edit-distance", "Read two lowercase strings on two lines. Print their Levenshtein edit distance.",
  "a=input();b=input();p=list(range(len(b)+1))\nfor i in range(1,len(a)+1):\n  c=[i]+[0]*len(b)\n  for j in range(1,len(b)+1):\n    c[j]=min(p[j]+1,c[j-1]+1,p[j-1]+(a[i-1]!=b[j-1]))\n  p=c\nprint(p[-1])", ["kitten\nsitting\n","abc\nabc\n","\nabc\n","flaw\nlawn\n"])
t("grid-paths", "Read r and c (1..15). Print the number of paths from the top-left to the bottom-right of an r x c grid moving only right or down.",
  "import math;r,c=map(int,input().split());print(math.comb(r+c-2,r-1))", ["1 1\n","2 2\n","3 7\n","15 15\n"])
t("bfs-grid", "The first line has r and c, then r lines of `.` (open) and `#` (wall). Print the length of the shortest path (steps between 4-neighbour cells) from top-left to bottom-right, or -1. Both corners are open.",
  "from collections import deque\nr,c=map(int,input().split());g=[input() for _ in range(r)];d={(0,0):0};q=deque([(0,0)])\nwhile q:\n  y,x=q.popleft()\n  for dy,dx in((1,0),(-1,0),(0,1),(0,-1)):\n    ny,nx=y+dy,x+dx\n    if 0<=ny<r and 0<=nx<c and g[ny][nx]=='.' and (ny,nx) not in d:d[(ny,nx)]=d[(y,x)]+1;q.append((ny,nx))\nprint(d.get((r-1,c-1),-1))", ["3 3\n...\n.#.\n...\n","2 2\n.#\n#.\n","1 1\n.\n","3 4\n..#.\n#...\n.#..\n"])
