// 渠道进程仅在显式开发模式下同步加载本地配置，巡检未设置 NODE_ENV 时也只用注入值。
if (process.env.NODE_ENV === 'development') {
  require('./load-env.js');
}

export {};
