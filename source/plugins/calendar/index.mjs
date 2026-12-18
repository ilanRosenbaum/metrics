//Setup
export default async function({login, q, data, imports, graphql, queries, account}, {enabled = false, extras = false} = {}) {
  //Plugin execution
  try {
    //Check if plugin is enabled and requirements are met
    if ((!q.calendar) || (!imports.metadata.plugins.calendar.enabled(enabled, {extras})))
      return null

    //Load inputs
    let {limit} = imports.metadata.plugins.calendar.inputs({data, account, q})

    //Compute boundaries
    const now = new Date()
    const registration = new Date(data.user.createdAt).getUTCFullYear()
    const end = now.getUTCFullYear()
    const start = limit > 0 ? end - limit + 1 : registration + Math.min(limit, 0)

    //Load contribution calendar
    console.debug(`metrics/compute/${login}/plugins > calendar > processing years ${start} to ${end}`)
    const calendar = {years: []}
    for (let year = start; year <= end; year++) {
      console.debug(`metrics/compute/${login}/plugins > calendar > processing year ${year}`)
      const weeks = []
      const newyear = new Date(Date.UTC(year, 0, 1))
      const endyear = year === end ? now : new Date(Date.UTC(year + 1, 0, 1))
      for (let from = new Date(newyear); from < endyear;) {
        //Set date range and ensure we start on sundays
        let to = new Date(from)
        to.setUTCHours(+4 * 7 * 24)
        if (to.getUTCDay())
          to.setUTCHours(-to.getUTCDay() * 24)
        if (to > endyear)
          to = endyear

        //GitHub uses inclusive endpoints. Only the current range ends at the current time.
        const dto = year === end && to === endyear ? now : new Date(to.getTime() - 1)
        //Fetch data from api
        console.debug(`metrics/compute/${login}/plugins > calendar > loading calendar from "${from.toISOString()}" to "${dto.toISOString()}"`)
        const {user: {calendar: {contributionCalendar}}} = await graphql(queries.calendar.default({login, from: from.toISOString(), to: dto.toISOString()}))
        weeks.push(...contributionCalendar.weeks)
        //Set next date range start
        from = new Date(to)
      }
      calendar.years.unshift({year, weeks})
    }

    //Results
    return calendar
  }
  //Handle errors
  catch (error) {
    throw imports.format.error(error)
  }
}
