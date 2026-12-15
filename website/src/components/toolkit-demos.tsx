import { useId, useState, type ReactNode } from 'react'
import {
  activeSkill,
  lintExamples,
  skillTasks,
  testingExamples,
  toolkitSteps,
} from './toolkit-state'

const orange = '#ff996b'
const violet = '#bca6ff'
const quiet = '#a39eaa'

export function ToolkitHero({ base }: { base: string }) {
  const id = useId()
  return (
    <svg
      className="toolkit-hero-art toolkit-art"
      viewBox="0 0 560 450"
      aria-label="Four database engineering workflows"
    >
      <defs>
        <linearGradient
          id={id + '-wire'}
          gradientUnits="userSpaceOnUse"
          x1="90"
          y1="90"
          x2="435"
          y2="340"
        >
          <stop stopColor="#7757ea" />
          <stop offset=".65" stopColor="#ff4002" />
          <stop offset="1" stopColor={orange} />
        </linearGradient>
        <pattern id={id + '-dots'} width="18" height="18" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1" fill="#ffffff23" />
        </pattern>
      </defs>
      <rect width="560" height="450" fill={'url(#' + id + '-dots)'} />
      {[87, 120, 166, 205].map((radius) => (
        <circle key={radius} cx="280" cy="225" r={radius} fill="none" stroke="#ffffff26" />
      ))}
      <Flow
        color={'url(#' + id + '-wire)'}
        d="M120 111V202Q120 225 143 225H417Q440 225 440 202V111 M120 345V248Q120 225 143 225M417 225Q440 225 440 248V345"
      />
      <image href={base + 'logo.svg'} x="220" y="165" width="120" height="120" />
      {toolkitSteps.map(({ id: section, label, title, detail }, index) => {
        const x = index % 2 === 0 ? 17 : 339
        const y = index < 2 ? 41 : 303
        return (
          <a key={section} href={'#' + section} aria-label={label}>
            <rect x={x} y={y} width="204" height="106" rx="12" fill="#211d24" stroke="#5b4d62" />
            <text x={x + 16} y={y + 27} fill={index % 2 === 0 ? violet : orange} fontSize="13">
              {label.toUpperCase()}
            </text>
            <text x={x + 16} y={y + 57} fill="#faf8f5" fontSize="19">
              {title}
            </text>
            <text x={x + 16} y={y + 84} fill={quiet} fontSize="14">
              {detail}
            </text>
          </a>
        )
      })}
    </svg>
  )
}

export function Flow({ d, color }: { d: string; color: string }) {
  return (
    <g fill="none" stroke={color} strokeLinecap="round">
      <path d={d} strokeWidth="8" opacity=".16" />
      <path d={d} strokeWidth="2.5" className="toolkit-flow" />
    </g>
  )
}

function Diagram({ label, children }: { label: string; children: ReactNode }) {
  const dots = useId()
  return (
    <svg className="toolkit-art" viewBox="0 0 560 340" role="group" aria-label={label}>
      <defs>
        <pattern id={dots} width="18" height="18" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1" fill="#ffffff22" />
        </pattern>
      </defs>
      <rect width="560" height="340" fill={'url(#' + dots + ')'} />
      {children}
    </svg>
  )
}

function Label({
  x,
  y,
  color = '#faf8f5',
  children,
}: {
  x: number
  y: number
  color?: string
  children: ReactNode
}) {
  return (
    <text x={x} y={y} fill={color} textAnchor="middle" fontSize="17">
      {children}
    </text>
  )
}

function Icon({ x, y, shape, color }: { x: number; y: number; shape: string; color: string }) {
  return (
    <g
      transform={'translate(' + x + ' ' + y + ')'}
      stroke={color}
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle r="43" fill="#251f2d" strokeOpacity=".6" />
      <path d={shape} fill="none" />
    </g>
  )
}

const shield = 'M0 -28L25 -19V0Q24 19 0 30Q-24 19 -25 0V-19Z M-12 0l8 8 16-18'
const database =
  'M-25 -16a25 10 0 1 0 50 0a25 10 0 1 0 -50 0v32a25 10 0 0 0 50 0v-32 M-25 0a25 10 0 0 0 50 0'
const person = 'M-10 -12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0 M-22 22q2-22 22-22t22 22z'

export function DemoChoices<T extends string>({
  options,
  selected,
  onChange,
  label,
}: {
  options: readonly T[]
  selected: T
  onChange: (value: T) => void
  label: string
}) {
  return (
    <div className="toolkit-choices" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === selected}
          onClick={() => onChange(option)}
        >
          {option}
        </button>
      ))}
    </div>
  )
}

export function LintDemo() {
  const [choice, setChoice] = useState<(typeof lintExamples)[number]['label']>(
    lintExamples[0].label,
  )
  const example = lintExamples.find(({ label }) => label === choice)!
  const safe = choice === 'Use client'
  return (
    <figure className="toolkit-demo">
      <Diagram label={example.result}>
        <path
          d="M77 183C160 27 400 27 478 183M77 183H478"
          fill="none"
          stroke="#55505b"
          strokeWidth="2"
        />
        <Flow
          color={safe ? violet : orange}
          d={safe ? 'M77 183H478' : 'M77 183C160 27 400 27 478 183'}
        />
        <Icon
          x={77}
          y={183}
          shape="M-12 -14l-14 14 14 14M12 -14l14 14-14 14M7 -20l-14 40"
          color={violet}
        />
        <Icon x={280} y={183} shape={shield} color={safe ? violet : quiet} />
        <Icon x={478} y={183} shape={database} color={orange} />
        <Label x={280} y={45} color={safe ? quiet : orange}>
          Direct Kysely query
        </Label>
        <Label x={77} y={252}>
          Application
        </Label>
        <Label x={280} y={252}>
          ZenStack client
        </Label>
        <Label x={478} y={252}>
          Database
        </Label>
        <Label x={280} y={307} color={safe ? violet : orange}>
          {example.result}
        </Label>
      </Diagram>
      <DemoChoices
        label="Query path"
        options={lintExamples.map(({ label }) => label)}
        selected={choice}
        onChange={setChoice}
      />
      <figcaption aria-live="polite">{example.description}</figcaption>
    </figure>
  )
}

export function TestingDemo() {
  const [choice, setChoice] = useState<(typeof testingExamples)[number]['label']>(
    testingExamples[0].label,
  )
  const example = testingExamples.find(({ label }) => label === choice)!
  const mock = choice === 'Typed mock'
  const owner = choice === 'Owner'
  const flow = mock ? 'M77 93H460' : owner ? 'M77 93Q185 93 248 171H468' : 'M77 240Q185 240 248 171'
  return (
    <figure className="toolkit-demo">
      <Diagram label={example.result}>
        <path
          d="M77 93Q185 93 248 171H468M77 240Q185 240 248 171M77 93H460"
          fill="none"
          stroke="#55505b"
          strokeWidth="2"
        />
        <Flow d={flow} color={mock || owner ? violet : orange} />
        <Icon x={77} y={93} color={owner ? orange : quiet} shape={person} />
        <Icon x={77} y={240} color={!mock && !owner ? orange : quiet} shape={person} />
        <Icon x={248} y={171} color={mock ? quiet : violet} shape={shield} />
        <Icon x={468} y={171} color={mock ? quiet : orange} shape={database} />
        <rect
          x="419"
          y="71"
          width="83"
          height="39"
          rx="8"
          fill="#251f2d"
          stroke={mock ? violet : quiet}
          strokeDasharray="4 4"
        />
        <Label x={460} y={97} color={mock ? violet : quiet}>
          Fixture
        </Label>
        <Label x={77} y={155}>
          Owner
        </Label>
        <Label x={77} y={304}>
          Other user
        </Label>
        <Label x={248} y={239}>
          Access policy
        </Label>
        <Label x={468} y={239}>
          Test data
        </Label>
        <Label x={345} y={304} color={mock || owner ? violet : orange}>
          {example.result}
        </Label>
      </Diagram>
      <DemoChoices
        label="Test identity or fixture"
        options={testingExamples.map(({ label }) => label)}
        selected={choice}
        onChange={setChoice}
      />
      <figcaption aria-live="polite">{example.description}</figcaption>
    </figure>
  )
}

const tasks = ['Lint', 'Test', 'Migrate'] as const

export function SkillsDemo({ inventory }: { inventory: readonly string[] }) {
  const [task, setTask] = useState<(typeof tasks)[number]>('Lint')
  const selected = activeSkill(task, inventory)
  return (
    <figure className="toolkit-demo">
      <Diagram label={selected ? 'Recommended skill: ' + selected : 'Packaged skills'}>
        {[78, 115, 149].map((radius) => (
          <circle key={radius} cx="280" cy="169" r={radius} fill="none" stroke="#514858" />
        ))}
        {inventory.map((skill, index) => {
          const angle = (index * 2 * Math.PI) / inventory.length - Math.PI / 2
          const x = 280 + 136 * Math.cos(angle)
          const y = 169 + 136 * Math.sin(angle)
          const active = selected === skill
          const recommendation = tasks.find((candidate) => skillTasks[candidate].skill === skill)
          const picture = (
            <g stroke={active ? orange : quiet} strokeWidth="1.5">
              {active && <Flow d={'M280 169L' + x + ' ' + y} color={orange} />}
              <circle cx={x} cy={y} r={active ? 22 : 16} fill={active ? '#482718' : '#211d25'} />
              <path
                transform={'translate(' + x + ' ' + y + ')'}
                d="M-6 -8h12v16h-12zM-3 -3h6m-6 5h6"
                fill="none"
              />
            </g>
          )
          if (!recommendation) return <g key={skill}>{picture}</g>
          return (
            <g
              key={skill}
              className="toolkit-diagram-button"
              role="button"
              tabIndex={0}
              aria-label={skill}
              aria-pressed={active}
              onClick={() => setTask(recommendation)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                setTask(recommendation)
              }}
            >
              {picture}
            </g>
          )
        })}
        <circle cx="280" cy="169" r="67" fill="#261f31" stroke={violet} />
        <path
          d="M280 126l5 15 15 5-15 5-5 15-5-15-15-5 15-5z"
          stroke={violet}
          fill="none"
          strokeWidth="2"
        />
        <Label x={280} y={193}>
          {task}
        </Label>
        <Label x={280} y={215} color={violet}>
          Intent
        </Label>
      </Diagram>
      <DemoChoices label="Agent task" options={tasks} selected={task} onChange={setTask} />
      <figcaption aria-live="polite">
        {selected && (
          <>
            <code>{selected}</code> ·{' '}
          </>
        )}
        {skillTasks[task].description} Skills do not grant database access.
      </figcaption>
    </figure>
  )
}
