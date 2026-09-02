import ZAI from 'z-ai-web-dev-sdk'
import fs from 'fs'
const zai = await ZAI.create()
const b64 = fs.readFileSync('/home/z/my-project/db/thumbnails/vid-test-thumb-01/1788337561945.jpg').toString('base64')
const res = await zai.chat.completions.createVision({
  messages: [{ role: 'user', content: [
    { type: 'text', text: 'This is a YouTube thumbnail. Answer strictly: 1) Is there large bold text? If yes, transcribe it EXACTLY. 2) Is the text clearly readable (yes/no)? 3) Describe the background in one sentence. 4) Would this catch clicks (yes/no + one reason)?' },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } }
  ]}],
  thinking: { type: 'disabled' }
})
console.log(res.choices[0]?.message?.content)
