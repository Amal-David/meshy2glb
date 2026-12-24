import { defineConfig } from '@playwright/test';
// TEST_PORT: for when something else already uses 8765.
const port=Number(process.env.TEST_PORT??8765);
export default defineConfig({
  testDir:'./tests/browser', timeout:90000, workers:1, retries:0,
  use:{baseURL:`http://127.0.0.1:${port}`,viewport:{width:1280,height:900},headless:true,screenshot:'only-on-failure',trace:'retain-on-failure',launchOptions:{args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']}},
  webServer:{command:`python3 -m http.server ${port} --bind 127.0.0.1`,port,reuseExistingServer:false},
  reporter:[['list'],['html',{open:'never'}]]
});
