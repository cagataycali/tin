// Binary trees: allocate and free many small trees (the benchmarks-game shape).
#include <stdio.h>
#include <stdlib.h>
typedef struct Tree { struct Tree *left, *right; } Tree; // NULL = Empty
static Tree *make(int depth) {
  Tree *t = malloc(sizeof *t);
  t->left = depth == 0 ? NULL : make(depth - 1);
  t->right = depth == 0 ? NULL : make(depth - 1);
  return t;
}
static int check(const Tree *t) { return t ? 1 + check(t->left) + check(t->right) : 0; }
static void drop(Tree *t) { if (t) { drop(t->left); drop(t->right); free(t); } }
int main(int argc, char **argv) {
  int n = argc > 1 ? atoi(argv[1]) : 10, vd = n > 6 ? n : 6;
  int max_depth = vd, stretch = max_depth + 1;
  Tree *st = make(stretch);
  printf("stretch tree of depth %d\t check: %d\n", stretch, check(st));
  drop(st);
  Tree *long_lived = make(max_depth);
  for (int depth = 4; depth <= max_depth; depth += 2) {
    int iterations = 1 << (max_depth - depth + 4), total = 0;
    for (int i = 0; i < iterations; i++) { Tree *t = make(depth); total += check(t); drop(t); }
    printf("%d\t trees of depth %d\t check: %d\n", iterations, depth, total);
  }
  printf("long lived tree of depth %d\t check: %d\n", max_depth, check(long_lived));
  drop(long_lived);
  return 0;
}
