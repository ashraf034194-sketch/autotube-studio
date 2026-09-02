import ZAI from 'z-ai-web-dev-sdk'
import fs from 'fs'
const zai = await ZAI.create()
const b64 = fs.readFileSync('/home/z/my-project/db/thumbnails/vid-1788337789573-pvx06v/1788337879468.jpg').toString('base64')
const res = await zai.chat.completions.createVision({
  messages: [{ role: 'user', content: [
    { type: 'text', text: 'YouTube thumbnail check: 1) transcribe the big text exactly 2) readable? (yes/no) 3) background in 8 words' },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } }
  ]}],
  thinking: { type: 'disabled' }
})
console.log(res.choices[0]?.message?.content)
