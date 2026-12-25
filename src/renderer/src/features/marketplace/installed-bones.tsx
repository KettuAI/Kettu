import './market-installed.css'

/** Rows that are still being read, of the size of what will stand there. */
export function RowBones({ rows }: { rows: number }) {
  return (
    <div className="mkt-have" aria-busy="true">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="mkt-row mkt-bones mkt-bones--row" aria-hidden>
          <i />
          <div>
            <i style={{ width: `${[44, 58, 36][index % 3]}%` }} />
            <i style={{ width: `${[30, 24, 40][index % 3]}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}
