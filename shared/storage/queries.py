async def one(db, query, params=()):
    return await (await db.execute(query, params)).fetchone()


async def rows(db, query, params=()):
    return await (await db.execute(query, params)).fetchall()
