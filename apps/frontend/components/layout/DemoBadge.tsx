// Shown on every page while the demo API answers: the data is invented and nothing can be changed.
import s from './shell.module.css'

export function DemoBadge() {
  return <span className={s.demo} title="Demo: invented data, and every change is refused">Demo</span>
}
