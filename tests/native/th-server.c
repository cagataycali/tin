#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include "tinhost.h"
static void handle(int req){
  int n = th_serve_head(req); size_t l; const unsigned char* p = th_result(&l);
  char head[2048]; snprintf(head,sizeof head,"%.*s",(int)l,p); th_result_clear();
  unsigned char body[65536]; long tot=0;
  for(;;){ int k=th_body_read(req,body+tot,sizeof body-tot); if(k>0){tot+=k;continue;} if(k==0){th_park(&req,1,-1);continue;} break; }
  const char* hs = "content-type: text/event-stream\n";
  th_resp_start(req,200,hs,strlen(hs));
  char line[256];
  char* nl = strchr(head,'\n'); if(nl)*nl=0;
  int m = snprintf(line,sizeof line,"data: %s body=%ld\n\n", head, tot);
  th_body_write(req,(unsigned char*)line,m);
  for(int i=0;i<3;i++){ usleep(100000); m=snprintf(line,sizeof line,"data: tick %d\n\n",i); th_body_write(req,(unsigned char*)line,m); }
  (void)n;
}
int main(){ return th_serve(0, handle); }  // $PORT
