// 由 Vite 打包：?raw 导入文件内容（Agent 进程不加载 vite/client 的类型，那里面有浏览器的类型）
declare module '*?raw' {
  const content: string
  export default content
}
