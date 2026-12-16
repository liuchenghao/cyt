import fs from 'node:fs'
import path from 'node:path'

export function outputDirectory(root, name) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error('无效的产物目录')
  const directory = path.join(root, name)
  try { fs.mkdirSync(directory) } catch (error) { if (error.code !== 'EEXIST') throw error }
  const stat = fs.lstatSync(directory)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('产物目录不能是符号链接或普通文件')
  return directory
}

export function writeNewOutput(parent, name, files) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('无效的产物批次名称')
  const directory = path.join(parent, name)
  fs.mkdirSync(directory)
  try {
    for (const file of files) {
      if (!file.name || path.basename(file.name) !== file.name || /[\\\0]/.test(file.name) || ['.', '..'].includes(file.name)) throw new Error('无效的产物文件名')
      fs.writeFileSync(path.join(directory, file.name), file.bytes, { flag: 'wx' })
    }
  } catch (error) { fs.rmSync(directory, {recursive:true,force:true}); throw error }
  return directory
}
